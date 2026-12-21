import {
  ArrowDown01Icon,
  BotIcon,
  Download01Icon,
  InformationCircleIcon,
} from "@hugeicons/core-free-icons";
import { isInkling2MiniModelId } from "@linger/service-kit/featured-models";
import { useId, useState, type MouseEvent } from "react";

import { AutoHeight } from "@/components/ui/auto-height";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import { Hint } from "@/features/local-computer/computer-hint";
import { systemTownPolishMessages } from "@/features/resource-manager/town-tokens-lingerx/system-town-polish.messages";
import { CalmStatusDot } from "@/features/rooms/calm-status-lingerx/calm-status-dot";
import type { CalmStatusTone } from "@/features/rooms/calm-status-lingerx/calm-status-model";
import { useInterfaceMode } from "@/features/rooms/interface-mode/workspace-context";
import type { TeamHubLocalComputerPage } from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import type { Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { downloadSourceMessage } from "./download-source-label";
import {
  type AssignableLocalModelAgent,
  usedByAgentNames,
} from "./local-model-agents";
import { ModelBrandIcon } from "./local-model-brand-icon";
import {
  ApiAddress,
  ModelFacts,
  modelIssue,
  type ModelIssue,
  type VariantRowControls,
} from "./local-model-details";
import { blockedStatusMessage } from "./local-models-copy";
import { localModelsMessages as m } from "./local-models.messages";
import type {
  LocalModel,
  LocalModelAction,
  LocalModelsView,
} from "./local-models-queries";
import { useSteadyModelDownload } from "./steady-download";
import {
  blockedReason,
  computeDownloadEtaSeconds,
  downloadPercent,
  downloadStopped,
  formatDownloadTransferSpeed,
  formatGigabytes,
  formatRemainingTime,
  isModelOnComputer,
  isStandbyNoRoomModel,
  joinList,
  memoryReclaimable,
  modelBaseName,
  quantFidelityMeta,
  type ModelEntry,
  type ModelRecommendation,
  type ModelStatus,
} from "./local-models-rules";
import { CapabilityMatrix } from "./viz";
import {
  assessModelFluency,
  FluencyRatingBadge,
  InlineQuantSelector,
  localModelsHubUxMessages as hubUxMessages,
} from "./hub-ux-lingerx";

function recommendationLabel(
  recommendation: ModelRecommendation,
  isMac: boolean,
  t: Translate,
): string {
  if (recommendation === "recommended") return t(m.recommended);
  if (recommendation === "fits_now") return t(m.fitsRightNow);
  return t(isMac ? m.bestForThisMac : m.bestForThisComputer);
}

function rowTone(status: ModelStatus, expanded: boolean): string {
  if (status === "failed") {
    return cn(
      "bg-[var(--app-status-danger-surface)]/30",
      !expanded && "hover:bg-[var(--app-status-danger-surface)]/45",
    );
  }
  if (status === "unavailable") {
    return cn("bg-muted/20", !expanded && "hover:bg-muted/35");
  }
  return cn(expanded ? "bg-muted/[0.14]" : "bg-card hover:bg-muted/30");
}

const issueTone: Record<ModelIssue["tone"], string> = {
  danger: "text-app-danger",
  info: "text-app-info",
  warning: "text-app-warning",
};

interface RowStatusTag {
  readonly dotTone?: CalmStatusTone;
  readonly label: Message<string>;
  readonly working?: boolean;
}

const statusTags: Record<ModelStatus, RowStatusTag> = {
  available: { label: m.statusAvailable },
  downloading: {
    dotTone: "queued",
    label: m.statusDownloading,
    working: true,
  },
  failed: { dotTone: "error", label: m.statusFailed },
  idle: { dotTone: "idle", label: m.statusIdle },
  loaded: { dotTone: "online", label: m.statusLoaded },
  loading: { dotTone: "queued", label: m.statusLoading, working: true },
  unavailable: { label: m.statusUnavailable },
};

/**
 * The label a row shows while an action that ends its current status is
 * under way: until a snapshot moves the model on, the status alone would
 * read as if nothing had happened.
 */
const endingLabels: Partial<Record<LocalModelAction, Message<string>>> = {
  cancel: m.endingCancel,
  remove: m.endingRemove,
  unload: m.endingUnload,
};

interface Handlers {
  onCancel: () => void;
  onDownload: () => void;
  onLoad: () => void;
  onRemove: () => void;
  onToggle: () => void;
  onUnload: () => void;
  onUseForAgents?: () => void;
}

function stopRowClick(event: MouseEvent) {
  event.stopPropagation();
}

// One short label for the row's state; a model that can simply be
// downloaded, or sits in standby, needs none.
function RowStatusLine({
  progress,
  status,
  tag,
}: {
  progress?: number;
  status: ModelStatus;
  tag?: RowStatusTag;
}) {
  const t = useT();
  if (!tag) return null;
  return (
    <span
      className="mt-0.5 flex min-w-0 items-start gap-1.5 text-xs text-muted-foreground"
      data-status-line=""
    >
      {tag.dotTone ? (
        <CalmStatusDot
          className="mt-[5px]"
          halo={false}
          size="xs"
          tone={tag.dotTone}
        />
      ) : null}
      <span
        className={cn(
          "min-w-0 leading-snug",
          tag.working && "town-shimmer-text",
          status === "loaded"
            ? "font-medium text-app-success"
            : status === "failed"
              ? "text-app-danger"
              : tag.dotTone && "text-foreground",
        )}
      >
        {t(tag.label)}
        {progress === undefined ? null : ` · ${progress}%`}
      </span>
    </span>
  );
}

function RowSpecStrip({
  model,
  simpleMode,
  t,
}: {
  readonly model: LocalModel;
  readonly simpleMode: boolean;
  readonly t: Translate;
}) {
  const isMoe =
    model.architecture === "moe" && Boolean(model.active_parameters);
  const archText =
    isMoe && model.active_parameters && model.parameters
      ? t(m.archMoeSummary, {
          active: model.active_parameters,
          total: model.parameters,
        })
      : model.architecture === "dense" && model.parameters
        ? `${t(m.archDense)} ${model.parameters}`
        : null;

  const quantText =
    model.bits_per_weight !== undefined && model.bits_per_weight > 0
      ? `${model.quant} · ${t(m.quantBpw, { bpw: model.bits_per_weight.toFixed(2) })}`
      : model.quant_fidelity
        ? model.quant
        : null;
  const fidelity = quantFidelityMeta(model.quant_fidelity, t);
  const hasFluency = assessModelFluency(model) !== null;

  const qualityText =
    model.quality_score !== undefined && Number.isFinite(model.quality_score)
      ? t(m.qualityScoreShort, { score: Math.round(model.quality_score) })
      : null;

  const hasCapabilities =
    (Array.isArray(model.capabilities) && model.capabilities.length > 0) ||
    model.vision;

  const parts: string[] = [];
  if (!simpleMode) {
    if (archText) parts.push(archText);
    if (quantText) parts.push(quantText);
    if (fidelity) parts.push(fidelity.label);
    if (qualityText) parts.push(qualityText);
  }

  if (parts.length === 0 && !hasFluency && !hasCapabilities) return null;

  return (
    <span
      className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] tabular-nums text-muted-foreground"
      data-row-spec-strip=""
    >
      {parts.length > 0 ? (
        <span className="inline-flex flex-wrap items-center gap-x-1.5 gap-y-0.5 font-mono text-[11px]">
          {parts.map((part, idx) => (
            <span className="inline-flex items-center gap-1.5" key={part}>
              {idx > 0 ? <span aria-hidden="true">·</span> : null}
              <span>{part}</span>
            </span>
          ))}
        </span>
      ) : null}
      {hasFluency ? (
        <FluencyRatingBadge model={model} simpleMode={simpleMode} />
      ) : null}
      {hasCapabilities ? (
        <CapabilityMatrix
          capabilities={model.capabilities}
          compact
          labels={{
            coding: t(m.capabilityCoding),
            multilingual: t(m.capabilityMultilingual),
            reasoning: t(m.capabilityReasoning),
            tool_use: t(m.capabilityTools),
            vision: t(m.capabilityVision),
          }}
          vision={model.vision}
        />
      ) : null}
    </span>
  );
}

function RowMetadataPills({
  inlineMeta,
  status,
}: {
  inlineMeta: boolean;
  status: ModelStatus;
}) {
  const t = useT();
  return (
    <div
      className={cn(
        "col-span-2 row-start-2 flex flex-wrap items-center gap-1.5 pl-11",
        inlineMeta &&
          "@2xl:col-span-1 @2xl:col-start-2 @2xl:row-start-1 @2xl:justify-end @2xl:pl-0",
        status === "unavailable" && "opacity-60",
      )}
    >
      <span className="inline-flex h-5 items-center rounded-full bg-muted/80 px-2 text-xs font-medium text-foreground/80">
        {t(m.featured)}
      </span>
    </div>
  );
}

function DownloadProgress({
  model,
  progress,
}: {
  model: LocalModel;
  progress: number;
}) {
  const t = useT();
  const download = model.download;
  const isVerifying = download?.step === "verify";
  const shownProgress = isVerifying && !download?.total_bytes ? 100 : progress;

  const bytesText =
    download && download.total_bytes > 0
      ? t(m.downloadBytesProgress, {
          done: formatGigabytes(download.done_bytes, t),
          total: formatGigabytes(download.total_bytes, t),
        })
      : undefined;
  const speedText = !isVerifying
    ? formatDownloadTransferSpeed(download?.bytes_per_second, t)
    : undefined;
  const etaSeconds = computeDownloadEtaSeconds(download);
  const etaText =
    etaSeconds !== undefined ? formatRemainingTime(etaSeconds, t) : undefined;
  const sourceMessage = downloadSourceMessage(download?.source);
  const sourceText = sourceMessage ? t(sourceMessage) : undefined;
  const stepText = isVerifying ? t(m.downloadVerifying) : undefined;

  const metaItems = [
    bytesText,
    speedText,
    etaText,
    sourceText,
    stepText,
  ].filter((item): item is string => Boolean(item));

  return (
    <div className="space-y-1.5 px-4 pb-3" data-download-telemetry="">
      <span
        aria-label={t(m.downloadProgress, { name: model.name })}
        aria-valuemax={100}
        aria-valuemin={0}
        aria-valuenow={shownProgress}
        className="block h-1.5 overflow-hidden rounded-full bg-muted"
        role="progressbar"
      >
        <span
          className={cn(
            "block h-full origin-left rounded-full transition-transform duration-200 motion-reduce:transition-none",
            isVerifying ? "bg-telemetry-kv" : "bg-app-info",
          )}
          data-download-step={isVerifying ? "verify" : "download"}
          style={{ transform: `scaleX(${shownProgress / 100})` }}
        />
      </span>
      {metaItems.length > 0 ? (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-[11px] tabular-nums text-muted-foreground">
          {isVerifying ? (
            <CalmStatusDot
              size="xs"
              srLabel={t(systemTownPolishMessages.verifyingIntegrityCalm)}
              tone="queued"
            />
          ) : null}
          {metaItems.map((item, idx) => (
            <span className="inline-flex items-center gap-2" key={item}>
              {idx > 0 ? <span aria-hidden="true">·</span> : null}
              <span>{item}</span>
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/**
 * One catalog model on one Computer: a full-width Connectors-style card whose
 * header carries the status and one action, and which expands to the full
 * Tier-A Model Anatomy & Variant Explorer.
 */
export function ModelRow({
  assignableAgents = [],
  autoSwitchedForFit = false,
  computer,
  disabled,
  entry,
  expanded,
  groupKey,
  inSpotlight = false,
  onCancelEngineUpgrade,
  onSelectVariant,
  onUpdateDriver,
  onUpgradeEngine,
  requested,
  selectedForAgents = false,
  switchingForAgents = false,
  useReplacesStart = false,
  variantControls,
  variants,
  view,
  ...handlers
}: Handlers & {
  assignableAgents?: readonly AssignableLocalModelAgent[];
  /** True when the "Fits my computer" filter auto-selected a fitting quantization build. */
  autoSwitchedForFit?: boolean;
  computer?: TeamHubLocalComputerPage["items"][number];
  /** Actions are off: the Computer is offline, the viewer only reads, or one is pending. */
  disabled: boolean;
  entry: ModelEntry;
  expanded: boolean;
  /** Stable logical model group identifier for inline quantization selector targeting. */
  groupKey?: string;
  /** Rendered inside `FeaturedModelSpotlight`, which already carries the partner header. */
  inSpotlight?: boolean;
  onCancelEngineUpgrade?: () => void;
  onSelectVariant?: (modelId: string) => void;
  onUpdateDriver?: () => void;
  onUpgradeEngine?: () => void;
  /** An action asked for and not yet in a snapshot. */
  requested?: LocalModelAction;
  /** Whether this model is currently selected as the Computer's active local model. */
  selectedForAgents?: boolean;
  switchingForAgents?: boolean;
  /**
   * Agents follow only the Computer's one model, and Use loads it when they
   * need it, so Start beside Use on a stopped model would only repeat it.
   */
  useReplacesStart?: boolean;
  variantControls?: VariantRowControls;
  variants?: readonly ModelEntry[];
  view: LocalModelsView;
}) {
  const t = useT();
  const isSimpleMode = useInterfaceMode()?.simple === true;
  const [localVariantId, setLocalVariantId] = useState<string | undefined>(
    undefined,
  );
  const activeEntry =
    onSelectVariant || !localVariantId || !variants?.length
      ? entry
      : (variants.find((candidate) => candidate.model.id === localVariantId) ??
        entry);
  const usingUncontrolledSibling =
    !onSelectVariant && activeEntry.model.id !== entry.model.id;
  const handleSelectVariant = (nextModelId: string) => {
    if (onSelectVariant) {
      onSelectVariant(nextModelId);
    } else {
      setLocalVariantId(nextModelId);
    }
  };
  const effectiveRequested = usingUncontrolledSibling
    ? variantControls?.requestedOf(activeEntry.model.id)
    : requested;
  const effectiveDisabled = usingUncontrolledSibling
    ? disabled || Boolean(variantControls?.isBusy(activeEntry.model.id))
    : disabled;
  const effectiveSelectedForAgents = usingUncontrolledSibling
    ? Boolean(variantControls?.isSelectedForAgents(activeEntry))
    : selectedForAgents;
  const effectiveSwitchingForAgents = usingUncontrolledSibling
    ? variantControls?.switchingModelId === activeEntry.model.id
    : switchingForAgents;
  const effectiveHandlers: Handlers = usingUncontrolledSibling
    ? {
        onCancel: () =>
          variantControls
            ? variantControls.onCancel(activeEntry.model.id)
            : handlers.onCancel(),
        onDownload: () =>
          variantControls
            ? variantControls.onDownload(activeEntry.model.id)
            : handlers.onDownload(),
        onLoad: () =>
          variantControls
            ? variantControls.onLoad(activeEntry)
            : handlers.onLoad(),
        onRemove: handlers.onRemove,
        onToggle: handlers.onToggle,
        onUnload: () =>
          variantControls
            ? variantControls.onUnload(activeEntry)
            : handlers.onUnload(),
        onUseForAgents: variantControls?.canUseForAgents(activeEntry)
          ? () => variantControls.onUseForAgents(activeEntry)
          : handlers.onUseForAgents,
      }
    : handlers;

  const panelId = useId();
  // What is wrong, if anything, shows on the info icon in its color.
  const issue = modelIssue(activeEntry, view, t, computer);
  // The info icon shows the issue on hover; assistive technology reads it as
  // the row button's description.
  const issueId = useId();
  const { model } = activeEntry;
  const { download: steadyDownload } = useSteadyModelDownload(
    model.id,
    model.state,
    model.download,
  );
  const steadyModel =
    steadyDownload && steadyDownload !== model.download
      ? { ...model, download: steadyDownload }
      : model;
  // A requested load or download reads as started at once; the snapshot that
  // follows says how it went. A cancel can follow a download no snapshot
  // shows yet.
  const status: ModelStatus =
    effectiveRequested === "load"
      ? "loading"
      : effectiveRequested === "download" ||
          (effectiveRequested === "cancel" &&
            activeEntry.status === "available")
        ? "downloading"
        : activeEntry.status;
  const stopped = status === "failed" && downloadStopped(model);
  const standbyNoRoom = status === "idle" && isStandbyNoRoomModel(model);
  const availabilityKind =
    status === "available"
      ? "ready"
      : status === "unavailable"
        ? "blocked"
        : standbyNoRoom
          ? "standby_no_room"
          : "active";
  const ending = effectiveRequested && endingLabels[effectiveRequested];
  const boundAgentNames = usedByAgentNames(
    activeEntry,
    assignableAgents,
    view.computer.computer_id,
  );
  const agentsUse = effectiveSelectedForAgents || boundAgentNames.length > 0;
  // A stopped model the Agents use resumes; one no Agent uses, or one short
  // of memory (which may never have run), starts, as its info icon says.
  const resumable = status === "idle" && agentsUse && !standbyNoRoom;
  const reclaimable =
    status === "unavailable" && memoryReclaimable(view, model);
  const tag: RowStatusTag | undefined = ending
    ? {
        dotTone: statusTags[status].dotTone,
        label:
          stopped && effectiveRequested === "cancel" ? m.endingDiscard : ending,
        working: true,
      }
    : stopped
      ? { ...statusTags.failed, label: m.statusDownloadFailed }
      : standbyNoRoom
        ? { dotTone: "attention", label: m.statusNotEnoughMemory }
        : status === "unavailable"
          ? { label: blockedStatusMessage(model, reclaimable) }
          : status === "idle"
            ? {
                dotTone: "idle",
                // Only a model the Agents use starts again on its own.
                label: agentsUse ? m.statusStoppedAutoStart : m.statusStopped,
              }
            : status === "available"
              ? undefined
              : statusTags[status];
  const progress = downloadPercent(steadyModel);
  // One recommendation pill: live-memory recommendation before download, and
  // the best fit for this computer once it is installed.
  const isMac = view.computer.host?.platform === "darwin";
  const bestForHost =
    (status === "loaded" || status === "idle") && Boolean(model.best_for_host);
  const recommendation =
    status === "available" ? activeEntry.recommendation : undefined;
  const recommended = recommendation === "recommended" || bestForHost;
  const highlighted = recommended || recommendation === "fits_now";
  const featured =
    isInkling2MiniModelId(model.id) || model.group_id === "inkling-2-mini";
  const showFeaturedPill = featured && !inSpotlight;
  const displayName = modelBaseName(model);
  // Short of disk space is temporary, so only models this computer can never
  // run are dimmed.
  const mutedRow = status === "unavailable" && blockedReason(model) !== "disk";
  const hasMeta = showFeaturedPill;
  const damagedFiles =
    status === "failed" &&
    (model.error?.code === "CHECKSUM_MISMATCH" ||
      model.error?.code === "MODEL_FILES_MISSING" ||
      model.error?.code === "INVALID_STATE");

  const variantCount = variants ? variants.length : 0;
  const showUsedByChip =
    isModelOnComputer(model, status) && boundAgentNames.length > 0;
  const rowPostureAlert =
    status === "loaded"
      ? model.oom_retries && model.oom_retries > 0
        ? t(m.postureOomRetriesBadge, { count: model.oom_retries })
        : model.forced
          ? t(m.postureForcedBadge)
          : model.degraded
            ? t(m.postureDegradedBadge)
            : model.memory_pressure_warning
              ? t(m.tightMemoryIndicator)
              : null
      : null;

  // The button's word, what it does, the action it asks for, and its name
  // with the model for assistive technology.
  const statusAction = (
    {
      available: [
        m.actionDownload,
        effectiveHandlers.onDownload,
        "download",
        m.downloadModel,
      ],
      downloading: [
        commonMessages.cancel,
        effectiveHandlers.onCancel,
        "cancel",
        m.cancelModel,
      ],
      failed: stopped
        ? ([
            commonMessages.retry,
            effectiveHandlers.onDownload,
            "download",
            m.resumeDownloadModel,
          ] as const)
        : damagedFiles
          ? ([
              commonMessages.remove,
              effectiveHandlers.onRemove,
              "remove",
              m.removeModel,
            ] as const)
          : ([
              commonMessages.retry,
              effectiveHandlers.onLoad,
              "load",
              m.retryModel,
            ] as const),
      idle: resumable
        ? ([
            m.actionResume,
            effectiveHandlers.onLoad,
            "load",
            m.resumeModel,
          ] as const)
        : ([
            m.actionLoad,
            effectiveHandlers.onLoad,
            "load",
            m.loadModel,
          ] as const),
      loaded: [
        m.actionUnload,
        effectiveHandlers.onUnload,
        "unload",
        m.unloadModel,
      ],
      loading: null,
      unavailable: null,
    } as const
  )[status];
  const showsSwitchButton =
    !effectiveSelectedForAgents &&
    (status === "loaded" || status === "idle") &&
    Boolean(effectiveHandlers.onUseForAgents);
  const action =
    showsSwitchButton && useReplacesStart && status === "idle"
      ? null
      : statusAction;
  // Keep metadata pills on the second header row when a secondary CTA shares
  // the action bar, so the model title keeps room on dual-engine hosts.
  const inlineMeta = hasMeta && !showsSwitchButton;
  // A stopped download has no record to remove; discarding it deletes the
  // kept partial instead.
  const removable =
    status === "loaded" ||
    status === "idle" ||
    (status === "failed" && !stopped);

  return (
    <article
      className={cn(
        "@container relative overflow-hidden transition-colors duration-150 has-[button:focus-visible]:bg-muted/35 motion-reduce:transition-none",
        rowTone(
          status === "unavailable" && !mutedRow ? "available" : status,
          expanded,
        ),
      )}
      data-availability={availabilityKind}
      data-featured={featured || undefined}
      data-recommendation={recommendation}
      data-recommended={recommended || undefined}
      data-status={status}
    >
      <div
        className={cn(
          "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 px-4 py-3",
          inlineMeta && "@2xl:grid-cols-[minmax(0,1fr)_auto_auto]",
        )}
      >
        <button
          aria-controls={panelId}
          aria-describedby={issue ? issueId : undefined}
          aria-expanded={expanded}
          aria-label={displayName}
          className={cn(
            "col-span-2 col-start-1 row-start-1 flex min-w-0 items-center gap-3 rounded-md text-left transition-opacity duration-150 focus-visible:outline-none @md:col-span-1",
            mutedRow && "opacity-55 hover:opacity-85",
          )}
          onClick={handlers.onToggle}
          type="button"
        >
          <ModelBrandIcon model={model} muted={mutedRow} />
          <span className="min-w-0 flex-1">
            <span className="flex min-w-0 flex-wrap items-center gap-1.5">
              <span className="truncate text-sm font-medium text-foreground">
                {displayName}
              </span>
              {issue || model.description ? (
                <Hint
                  align="start"
                  floating
                  placement="top"
                  text={issue?.text ?? model.description}
                >
                  <span
                    aria-hidden
                    className={cn(
                      "inline-flex size-4 shrink-0 items-center justify-center transition-colors",
                      issue && !mutedRow
                        ? issueTone[issue.tone]
                        : "text-muted-foreground/50 hover:text-muted-foreground",
                    )}
                    data-issue={issue?.tone}
                  >
                    <Icon icon={InformationCircleIcon} size={13} />
                  </span>
                </Hint>
              ) : null}
              {recommendation ? (
                <StatusPill
                  tone={
                    recommendation === "recommended"
                      ? "info"
                      : recommendation === "fits_now"
                        ? "success"
                        : "neutral"
                  }
                >
                  {recommendationLabel(recommendation, isMac, t)}
                </StatusPill>
              ) : recommended ? (
                <span
                  className="town-badge town-badge-info"
                  data-best-for-host={bestForHost ? "true" : undefined}
                >
                  {t(m.recommended)}
                </span>
              ) : null}
              {rowPostureAlert ? (
                <StatusPill
                  tone={
                    model.memory_pressure_warning?.level === "high"
                      ? "danger"
                      : "warning"
                  }
                >
                  {rowPostureAlert}
                </StatusPill>
              ) : null}
              {autoSwitchedForFit ? (
                <Hint
                  align="start"
                  floating
                  placement="top"
                  text={t(hubUxMessages.fitFilterAutoSwitchedHint)}
                >
                  <span
                    className="town-badge town-badge-success"
                    data-auto-matched-badge=""
                  >
                    {t(hubUxMessages.fitFilterAutoSwitchedBadge)}
                  </span>
                </Hint>
              ) : null}
              {variantCount > 1 && !isSimpleMode ? (
                <span
                  className="town-badge town-badge-neutral tabular-nums"
                  data-variant-count-badge=""
                >
                  {t(m.variantCountBadge, { count: variantCount })}
                </span>
              ) : null}
              {showUsedByChip ? (
                <Hint
                  align="start"
                  floating
                  placement="top"
                  text={joinList(boundAgentNames, t)}
                >
                  <span
                    className="town-badge town-badge-neutral inline-flex items-center gap-1 tabular-nums"
                    data-used-by-chip=""
                  >
                    <Icon icon={BotIcon} size={11} />
                    {t(m.usedByRowChip, { count: boundAgentNames.length })}
                  </span>
                </Hint>
              ) : null}
            </span>
            {/* The unavailable group already says why; the featured card does not. */}
            {mutedRow && !inSpotlight ? null : (
              <RowStatusLine
                progress={
                  tag?.label === m.statusDownloading &&
                  steadyModel.download?.step !== "verify" &&
                  steadyModel.download?.total_bytes
                    ? progress
                    : undefined
                }
                status={status}
                tag={tag}
              />
            )}
            <RowSpecStrip model={model} simpleMode={isSimpleMode} t={t} />
          </span>
        </button>
        {issue ? (
          <span className="sr-only" id={issueId}>
            {issue.text}
          </span>
        ) : null}
        {hasMeta ? (
          <RowMetadataPills inlineMeta={inlineMeta} status={status} />
        ) : null}
        <div
          className={cn(
            "col-span-2 mt-0.5 flex flex-wrap items-center justify-end gap-1.5 border-t border-border/60 pt-2.5 @md:col-span-1 @md:col-start-2 @md:row-start-1 @md:mt-0 @md:flex-nowrap @md:border-t-0 @md:pt-0",
            hasMeta ? "row-start-3" : "row-start-2",
            inlineMeta && "@2xl:col-start-3",
          )}
        >
          {variants && variants.length >= 2 ? (
            <InlineQuantSelector
              autoSwitchedForFit={autoSwitchedForFit}
              disabled={Boolean(effectiveRequested)}
              groupKey={groupKey}
              modelDisplayName={displayName}
              onSelect={handleSelectVariant}
              selectedEntry={activeEntry}
              simpleMode={isSimpleMode}
              variants={variants}
              view={view}
            />
          ) : null}
          {showsSwitchButton ? (
            <Button
              aria-label={t(m.useModelNamed, { name: model.name })}
              className="px-2.5"
              data-voice-risk="never"
              disabled={effectiveDisabled}
              loading={effectiveSwitchingForAgents}
              onClick={(event) => {
                stopRowClick(event);
                effectiveHandlers.onUseForAgents?.();
              }}
              size="compact"
              tone="primary"
            >
              {t(m.useModel)}
            </Button>
          ) : null}
          {/* While a cancel, unload or remove is under way the status line says
              so; the button would only repeat it. */}
          {action && !(ending && effectiveRequested === action[2]) ? (
            <Button
              aria-label={t(action[3], { name: model.name })}
              className="px-2.5"
              data-voice-risk="never"
              disabled={effectiveDisabled}
              onClick={(event) => {
                stopRowClick(event);
                action[1]();
              }}
              size="compact"
              tone={
                status === "downloading"
                  ? "ghost"
                  : damagedFiles
                    ? "danger"
                    : highlighted
                      ? "primary"
                      : "subtle"
              }
            >
              {status === "available" ? (
                <Icon icon={Download01Icon} size={13} />
              ) : null}
              {t(action[0])}
            </Button>
          ) : null}
          <button
            aria-hidden
            className="grid size-7 shrink-0 place-items-center rounded-lg text-muted-foreground/45 outline-none transition-colors duration-150 hover:bg-muted/70 hover:text-muted-foreground focus:outline-none focus-visible:outline-none motion-reduce:transition-none"
            onClick={handlers.onToggle}
            tabIndex={-1}
            type="button"
          >
            <Icon
              className={cn(
                "transition-transform duration-200 motion-reduce:transition-none",
                !expanded && "-rotate-90",
              )}
              icon={ArrowDown01Icon}
              size={14}
            />
          </button>
        </div>
      </div>
      {activeEntry.status === "downloading" ? (
        <DownloadProgress model={steadyModel} progress={progress} />
      ) : null}
      <AutoHeight open={expanded}>
        <div
          aria-label={t(m.detailsOf, { name: model.name })}
          // Same inset as the header, so the footer's ends line up with the
          // icon and the chevron, and the figures sit centered in the card.
          className="border-t border-border/40 bg-muted/20 px-4 py-4"
          id={panelId}
          role="region"
        >
          <ModelFacts
            boundAgentNames={boundAgentNames}
            disabled={effectiveDisabled}
            entry={activeEntry}
            expanded={expanded}
            onCancelEngineUpgrade={onCancelEngineUpgrade}
            onSelectVariant={
              variants && variants.length >= 2 ? handleSelectVariant : undefined
            }
            onUpdateDriver={onUpdateDriver}
            onUpgradeEngine={onUpgradeEngine}
            variantControls={variantControls}
            variants={variants}
            view={view}
          />
          {/* One quiet line: the API address on request, then Remove. */}
          {model.endpoint || removable || stopped ? (
            <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-border/40 pt-3">
              {model.endpoint ? (
                <ApiAddress
                  endpoint={model.endpoint.base_url}
                  name={model.name}
                />
              ) : (
                <span />
              )}
              {removable || stopped ? (
                <Button
                  className="-mr-2.5 text-app-danger! hover:bg-[var(--app-status-danger-surface)]!"
                  data-voice-risk="never"
                  disabled={effectiveDisabled}
                  loading={
                    effectiveRequested === (removable ? "remove" : "cancel")
                  }
                  onClick={
                    removable
                      ? effectiveHandlers.onRemove
                      : effectiveHandlers.onCancel
                  }
                  size="compact"
                  tone="ghost"
                >
                  {t(removable ? m.removeFromComputer : m.discardDownload)}
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>
      </AutoHeight>
    </article>
  );
}
