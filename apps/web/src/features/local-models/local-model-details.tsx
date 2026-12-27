import {
  Alert02Icon,
  BookOpenTextIcon,
  BotIcon,
  BrainCircuitIcon,
  Copy01Icon,
  CpuIcon,
  Download01Icon,
  Download04Icon,
  LinkSquare02Icon,
  RamMemoryIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { sameLocalPiModel } from "@linger/service-kit/local-pi-model";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { Button } from "@/components/ui/button";
import { Icon, type IconSvgElement } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { StatusPill } from "@/components/ui/status-pill";
import type {
  TeamHubLocalComputerPage,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { writeClipboardText } from "@/lib/clipboard";
import { cn } from "@/lib/cn";

import { useCheckupInterfaceMode } from "./health-checkup/checkup-command-copy";
import { engineNameCopy } from "./local-model-engine";
import { LocalModelEngineUpgradeSection } from "./local-model-engine-upgrade";
import { LocalModelPerformanceSection } from "./local-model-performance";
import type { LocalModelStaticMetrics } from "./local-models-static-metrics-queries";
import {
  degradedDetailCopy,
  modelErrorCopy,
  modelNoteCopy,
  pressureWarningCopy,
  standbyMemoryShortfallCopy,
  unavailableCopy,
} from "./local-models-copy";
import { localModelsMessages as m } from "./local-models.messages";
import type {
  LocalModelAction,
  LocalModelPool,
  LocalModelsView,
} from "./local-models-queries";
import {
  baselineDeltaChips,
  blockedReason,
  contextLabel,
  contextThousands,
  degradationReasonLabel,
  formatGigabytes,
  formatPostureFull,
  hasMemoryFitShortfall,
  isModelOnComputer,
  isStandbyNoRoomModel,
  memoryReclaimable,
  offloadModeLabel,
  parseParameterBillions,
  placeName,
  poolFreeBytes,
  poolLabel,
  poolOtherBytes,
  poolUnaccountedBytes,
  quantFidelityMeta,
  quantMethodLabel,
  recommendationReasonLabel,
  requiredLoadBytes,
  safeModelSourceUrl,
  type ModelEntry,
} from "./local-models-rules";
import { classifyModelFluency } from "./locmodel-ux-lingerx/fluency-rating";
import { FluencyRatingBadge } from "./locmodel-ux-lingerx/fluency-rating-badge";
import {
  quantTierLabel,
  resolveQuantTier,
} from "./locmodel-ux-lingerx/inline-quant-selector";
import { localModelsUxMessages as ux } from "./locmodel-ux-lingerx/local-models-ux.messages";
import {
  ModelRuntimePresetsPanel,
  type ModelPresetAppliedEvent,
} from "./locmodel-ux-lingerx/model-runtime-presets-panel";
import {
  containsSimpleModeJargon,
  formatSimpleModelName,
} from "./locmodel-ux-lingerx/simple-mode-copy";
import {
  CapabilityMatrix,
  ComparisonBar,
  ModelStorageBreakdown,
  SegmentedBar,
  type ComparisonBarItem,
} from "./viz";

/** Category colors from the Nature palette, one per model holding memory. */
const segmentColors = ["bg-rain-500", "bg-lichen-500", "bg-sun-500"] as const;
/** Foundation components hold memory too, but are not models of the list. */
const componentColor = "bg-muted-foreground/40";

export interface VariantRowControls {
  readonly canUseForAgents: (entry: ModelEntry) => boolean;
  readonly isBusy: (modelId: string) => boolean;
  readonly isSelectedForAgents: (entry: ModelEntry) => boolean;
  readonly onCancel: (modelId: string) => void;
  readonly onDownload: (modelId: string) => void;
  readonly onLoad: (entry: ModelEntry) => void;
  readonly onUnload: (entry: ModelEntry) => void;
  readonly onUseForAgents: (entry: ModelEntry) => void;
  readonly requestedOf: (modelId: string) => LocalModelAction | undefined;
  readonly switchingModelId?: string | null;
}

function Fact({
  bordered = true,
  children,
  className,
  label,
}: {
  bordered?: boolean;
  children: ReactNode;
  className?: string;
  label: string;
}) {
  return (
    <div
      className={cn(
        "flex min-h-9 items-center gap-3 py-1.5 text-sm",
        bordered && "border-t border-border/70",
        className,
      )}
    >
      <span className="w-28 shrink-0 text-xs font-medium text-muted-foreground">
        {label}
      </span>
      <span className="min-w-0 flex-1 tabular-nums text-foreground">
        {children}
      </span>
    </div>
  );
}

/** Selects an element's text so it can be copied by hand when the clipboard is unavailable. */
function selectCodeText(element: HTMLElement | null) {
  if (!element) return;
  const selection = window.getSelection();
  if (!selection) return;
  const range = document.createRange();
  range.selectNodeContents(element);
  selection.removeAllRanges();
  selection.addRange(range);
}

// The model's local API address, for connecting other apps to it; hidden
// until asked for.
export function ApiAddress({
  endpoint,
  name,
}: {
  endpoint: string;
  name: string;
}) {
  const t = useT();
  const [shown, setShown] = useState(false);
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">(
    "idle",
  );
  const timerRef = useRef<number | undefined>(undefined);
  const codeRef = useRef<HTMLSpanElement>(null);

  useEffect(
    () => () => {
      window.clearTimeout(timerRef.current);
    },
    [],
  );

  function copy() {
    window.clearTimeout(timerRef.current);
    void writeClipboardText(endpoint)
      .then(() => {
        setCopyState("copied");
      })
      .catch(() => {
        selectCodeText(codeRef.current);
        setCopyState("failed");
      })
      .finally(() => {
        timerRef.current = window.setTimeout(() => setCopyState("idle"), 1_500);
      });
  }

  if (!shown) {
    return (
      <Button
        className="-ml-2.5"
        onClick={() => setShown(true)}
        size="compact"
        tone="ghost"
      >
        {t(m.showApiAddress)}
      </Button>
    );
  }
  return (
    <span className="flex min-w-0 items-center gap-1.5 text-xs">
      <span className="min-w-0 truncate text-foreground" ref={codeRef}>
        {endpoint}
      </span>
      <Button
        aria-label={t(
          copyState === "copied" ? m.copiedEndpointOf : m.copyEndpointOf,
          { name },
        )}
        className={copyState === "copied" ? "text-app-success" : undefined}
        onClick={copy}
        size="compactIcon"
        title={t(
          copyState === "copied" ? commonMessages.copied : m.copyEndpoint,
        )}
        tone="ghost"
      >
        <Icon
          icon={copyState === "copied" ? Tick02Icon : Copy01Icon}
          size={14}
        />
      </Button>
      {copyState === "copied" ? (
        <span className="shrink-0 text-xs text-muted-foreground" role="status">
          {t(commonMessages.copied)}
        </span>
      ) : copyState === "failed" ? (
        <span className="shrink-0 text-xs text-app-danger" role="alert">
          {t(commonMessages.copyFailed)}
        </span>
      ) : null}
    </span>
  );
}

// Whether Agents can reach a loaded model through Pi; a problem shows on the
// info icon like any other.
function agentAccessIssue(
  entry: ModelEntry,
  view: LocalModelsView,
  computer: TeamHubLocalComputerPage["items"][number] | undefined,
  t: Translate,
): ModelIssue | undefined {
  if (entry.status !== "loaded" || !computer || !entry.model.pi_model?.trim())
    return undefined;
  const runtimes = Array.isArray(computer.runtimes) ? computer.runtimes : [];
  const piRuntime = runtimes.find((runtime) => runtime?.type === "pi");
  if (piRuntime?.status === "ready") {
    const piModels = Array.isArray(piRuntime.models) ? piRuntime.models : [];
    return piModels.some(
      (item) => item && sameLocalPiModel(item.id, entry.model.pi_model),
    )
      ? undefined
      : { text: t(m.agentAccessPreparing), tone: "info" };
  }
  if (
    piRuntime?.status === "not_installed" &&
    view.computer.status === "online"
  )
    return { text: t(m.agentAccessPreparing), tone: "info" };
  return { text: t(m.agentAccessUnavailable), tone: "warning" };
}

// One of a model's key figures, read at a glance: what it is, its value,
// and its name.
function KeyFigure({
  icon,
  label,
  value,
}: {
  icon: IconSvgElement;
  label: string;
  value: ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-col items-center gap-1 px-3 text-center">
      <Icon className="text-muted-foreground" icon={icon} size={16} />
      <span className="max-w-full truncate text-sm font-semibold tabular-nums text-foreground">
        {value}
      </span>
      <span className="text-xs text-muted-foreground">{label}</span>
    </div>
  );
}

export function SpecTile({
  gauge,
  label,
  subline,
  value,
}: {
  gauge?: {
    readonly ratio: number;
    readonly tone: "danger" | "ok" | "warning";
  };
  label: string;
  subline?: ReactNode;
  value: ReactNode;
}) {
  return (
    <div className="min-w-0">
      <span className="block text-xs font-medium text-muted-foreground">
        {label}
      </span>
      <span className="mt-1 block text-sm font-semibold leading-snug tracking-[-0.015em] tabular-nums text-foreground">
        {value}
      </span>
      {gauge ? (
        <span
          aria-hidden
          className="mt-1.5 block h-1 max-w-28 overflow-hidden rounded-full bg-muted"
        >
          <span
            className={cn(
              "block h-full rounded-full transition-[width] duration-200",
              gauge.tone === "danger"
                ? "bg-app-danger/70"
                : gauge.tone === "warning"
                  ? "bg-app-warning/80"
                  : "bg-app-success/75",
            )}
            style={{
              width: `${Math.min(100, Math.max(6, gauge.ratio * 100))}%`,
            }}
          />
        </span>
      ) : null}
      {subline ? (
        <span className="mt-1 block text-xs leading-snug tabular-nums text-muted-foreground/80">
          {subline}
        </span>
      ) : null}
    </div>
  );
}

export function MetaItem({
  label,
  subline,
  value,
  wrapSubline = false,
}: {
  label: string;
  subline?: ReactNode;
  value: ReactNode;
  wrapSubline?: boolean;
}) {
  return (
    <div className="min-w-0">
      <span className="block text-xs text-muted-foreground/80">{label}</span>
      <span className="mt-0.5 block truncate text-xs font-medium text-foreground/90">
        {value}
      </span>
      {subline ? (
        <span
          className={cn(
            "mt-0.5 block text-xs text-muted-foreground/75",
            wrapSubline ? "leading-snug" : "truncate",
          )}
        >
          {subline}
        </span>
      ) : null}
    </div>
  );
}

/** Everything about one model on one Computer, shown when its row expands. */
export interface ModelIssue {
  readonly text: string;
  readonly tone: "danger" | "info" | "warning";
}

/**
 * What is wrong with a model right now, if anything, for the row's info
 * icon: an error, why it cannot be downloaded, or memory it lacks or strains.
 */
export function modelIssue(
  entry: ModelEntry,
  view: LocalModelsView,
  t: Translate,
  computer?: TeamHubLocalComputerPage["items"][number],
): ModelIssue | undefined {
  const { model, status } = entry;
  if (model.error)
    return { text: modelErrorCopy(model.error, t), tone: "danger" };
  // Too large wins over whatever else the Computer reported, as on the row;
  // a memory reason already words the sizes.
  if (
    status === "unavailable" &&
    blockedReason(model) === "too_large" &&
    model.availability?.reason?.code !== "MEMORY_INSUFFICIENT"
  )
    return { text: t(m.blockedTooLarge), tone: "danger" };
  if (status === "unavailable") {
    const reclaimable = memoryReclaimable(view, model);
    return {
      text: unavailableCopy(
        model.availability?.reason,
        reclaimable,
        t,
        engineNameCopy(model),
      ),
      tone:
        model.availability?.reason?.code === "DRIVER_UPDATE_REQUIRED" ||
        reclaimable
          ? "warning"
          : "danger",
    };
  }
  if (
    status === "idle" &&
    isStandbyNoRoomModel(model) &&
    hasMemoryFitShortfall(model)
  )
    return { text: standbyMemoryShortfallCopy(model, t), tone: "warning" };
  if (model.note)
    return {
      text: modelNoteCopy(model.note.code, placeName(view, model.pool, t), t),
      tone: "warning",
    };
  if (status !== "loaded") return undefined;
  const pressure = pressureWarningCopy(model.memory_pressure_warning, t);
  if (pressure) return { text: pressure.detail, tone: "warning" };
  const access = agentAccessIssue(entry, view, computer, t);
  if (access) return access;
  const degraded = degradedDetailCopy(model, t);
  return degraded ? { text: degraded, tone: "info" } : undefined;
}

function formatTokensPerSec(value: number): string {
  return value >= 100 ? String(Math.round(value)) : value.toFixed(1);
}

function FidelityPips({ level }: { readonly level: number }) {
  return (
    <span aria-hidden="true" className="inline-flex items-center gap-0.5">
      {[1, 2, 3, 4, 5].map((step) => (
        <span
          className={cn(
            "h-1.5 w-2 rounded-[1px]",
            step <= level ? "bg-telemetry-weights" : "bg-border",
          )}
          key={step}
        />
      ))}
    </span>
  );
}

function VariantComparisonTable({
  controls,
  defaultModelId,
  disabled,
  isSimpleMode = false,
  onSelectVariant,
  t,
  variants,
  view,
}: {
  readonly controls?: VariantRowControls;
  readonly defaultModelId: string;
  readonly disabled: boolean;
  readonly isSimpleMode?: boolean;
  readonly onSelectVariant?: (modelId: string) => void;
  readonly t: Translate;
  readonly variants: readonly ModelEntry[];
  readonly view: LocalModelsView;
}) {
  if (variants.length <= 1) return null;

  return (
    <div
      className="rounded-xl border border-border/70 bg-card/70"
      data-variant-comparison=""
    >
      <div className="flex items-center justify-between gap-2 border-b border-border/60 px-3.5 py-2">
        <span className="text-xs font-medium text-foreground">
          {t(isSimpleMode ? ux.simpleVariantsHeading : m.variantsHeading, {
            count: variants.length,
          })}
        </span>
      </div>
      <div className="overflow-x-auto">
        <table
          className={cn(
            "w-full text-left text-xs",
            isSimpleMode ? "min-w-[420px]" : "min-w-[560px]",
          )}
        >
          <thead className="bg-muted/40 text-[11px] text-muted-foreground">
            <tr>
              <th className="whitespace-nowrap px-3 py-2 font-medium">
                {t(m.variantsColVariant)}
              </th>
              {!isSimpleMode ? (
                <th className="whitespace-nowrap px-3 py-2 font-medium">
                  {t(m.variantsColEngine)}
                </th>
              ) : null}
              <th className="whitespace-nowrap px-3 py-2 text-right font-medium">
                {t(m.variantsColMemoryDisk)}
              </th>
              {!isSimpleMode ? (
                <th className="whitespace-nowrap px-3 py-2 font-medium">
                  {t(m.variantsColBaseline)}
                </th>
              ) : null}
              <th className="whitespace-nowrap px-3 py-2 text-right font-medium">
                {t(
                  isSimpleMode
                    ? ux.simpleVariantsColSpeed
                    : m.variantsColSpeedQuality,
                )}
              </th>
              <th className="whitespace-nowrap px-3 py-2 text-right font-medium">
                {t(m.variantsColAction)}
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border/50">
            {variants.map((variant) => {
              const vm = variant.model;
              const isDefault = vm.id === defaultModelId;
              const fidelity = quantFidelityMeta(vm.quant_fidelity, t);
              const engineName = engineNameCopy(vm);
              const deltas = isSimpleMode
                ? []
                : baselineDeltaChips(vm.baseline_comparison, t);
              const speedValue =
                vm.tokens_per_second ?? vm.estimated_tokens_per_second;
              const speedEstimated =
                vm.tokens_per_second === undefined &&
                vm.estimated_tokens_per_second !== undefined;
              const simpleFluency = isSimpleMode
                ? classifyModelFluency(variant, view)
                : null;
              const variantLabel = isSimpleMode
                ? quantTierLabel(resolveQuantTier(vm), t)
                : vm.quant;
              const accessibleVariantName = isSimpleMode
                ? formatSimpleModelName(vm, t(ux.simpleFallbackModelName))
                : vm.name;
              const isRecommendedPick =
                vm.suitability_rank === 1 ||
                Boolean(vm.best_for_host) ||
                vm.recommended;
              const rowDisabled = disabled || Boolean(controls?.isBusy(vm.id));
              const requested = controls?.requestedOf(vm.id);
              const selectedForAgents =
                controls?.isSelectedForAgents(variant) ?? false;
              const canUse =
                !selectedForAgents &&
                Boolean(controls?.canUseForAgents(variant));
              const switchingThis = controls?.switchingModelId === vm.id;

              return (
                <tr
                  className={cn(
                    isDefault ? "bg-muted/25" : "bg-transparent",
                    variant.status === "unavailable" && "opacity-60",
                  )}
                  data-variant-row={vm.id}
                  data-variant-selected={isDefault ? "true" : "false"}
                  key={vm.id}
                >
                  <td className="px-3 py-2.5 align-middle">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span
                        className={cn(
                          "font-medium text-foreground",
                          !isSimpleMode && "font-mono",
                        )}
                      >
                        {variantLabel}
                      </span>
                      {!isSimpleMode && vm.bits_per_weight ? (
                        <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                          {t(m.quantBpw, {
                            bpw: vm.bits_per_weight.toFixed(2),
                          })}
                        </span>
                      ) : null}
                      {isRecommendedPick ? (
                        <StatusPill tone="info">{t(m.recommended)}</StatusPill>
                      ) : isDefault ? (
                        <span className="town-badge town-badge-neutral">
                          {t(m.variantsCurrentBadge)}
                        </span>
                      ) : null}
                    </div>
                    {fidelity ? (
                      <div className="mt-1 flex items-center gap-1.5 text-[11px] text-muted-foreground">
                        <FidelityPips level={fidelity.level} />
                        <span>{fidelity.label}</span>
                      </div>
                    ) : null}
                  </td>
                  {!isSimpleMode ? (
                    <td className="whitespace-nowrap px-3 py-2.5 align-middle text-muted-foreground">
                      {engineName ?? "—"}
                    </td>
                  ) : null}
                  <td className="whitespace-nowrap px-3 py-2.5 text-right align-middle font-mono tabular-nums text-foreground">
                    <div>
                      {formatGigabytes(
                        variant.status === "loaded"
                          ? vm.memory_bytes
                          : requiredLoadBytes(vm),
                        t,
                      )}
                      {vm.host_ram_bytes && vm.host_ram_bytes > 0
                        ? ` + ${formatGigabytes(vm.host_ram_bytes, t)}`
                        : ""}
                    </div>
                    <div className="text-[11px] text-muted-foreground">
                      {formatGigabytes(vm.download_bytes, t)}
                    </div>
                  </td>
                  {!isSimpleMode ? (
                    <td className="px-3 py-2.5 align-middle">
                      {deltas.length > 0 ? (
                        <div className="flex flex-wrap gap-1">
                          {deltas.map((delta) => (
                            <span
                              className="inline-flex rounded-sm bg-muted px-1.5 py-0.5 font-mono text-[10px] tabular-nums text-foreground/85"
                              key={delta}
                            >
                              {delta}
                            </span>
                          ))}
                        </div>
                      ) : (
                        <span className="text-muted-foreground/60">—</span>
                      )}
                    </td>
                  ) : null}
                  <td
                    className={cn(
                      "whitespace-nowrap px-3 py-2.5 text-right align-middle tabular-nums",
                      !isSimpleMode && "font-mono",
                    )}
                  >
                    {isSimpleMode ? (
                      <div className="inline-flex flex-col items-end gap-1">
                        {simpleFluency ? (
                          <FluencyRatingBadge entry={variant} view={view} />
                        ) : null}
                        {vm.quality_score !== undefined ? (
                          <div className="text-[11px] text-muted-foreground">
                            {t(m.qualityScoreShort, {
                              score: Math.round(vm.quality_score),
                            })}
                          </div>
                        ) : !simpleFluency ? (
                          <span className="text-muted-foreground/60">—</span>
                        ) : null}
                      </div>
                    ) : (
                      <>
                        {speedValue !== undefined ? (
                          <div
                            className={
                              speedEstimated
                                ? "text-muted-foreground"
                                : "text-foreground"
                            }
                          >
                            {speedEstimated
                              ? t(m.speedEstimatedShort, {
                                  value: formatTokensPerSec(speedValue),
                                })
                              : t(m.speedTokensPerSec, {
                                  value: formatTokensPerSec(speedValue),
                                })}
                          </div>
                        ) : null}
                        {vm.quality_score !== undefined ? (
                          <div className="text-[11px] text-muted-foreground">
                            {t(m.qualityScoreShort, {
                              score: Math.round(vm.quality_score),
                            })}
                          </div>
                        ) : speedValue === undefined ? (
                          <span className="text-muted-foreground/60">—</span>
                        ) : null}
                      </>
                    )}
                  </td>
                  <td className="whitespace-nowrap px-3 py-2.5 text-right align-middle">
                    {isDefault ? (
                      <span className="text-[11px] font-medium text-muted-foreground">
                        {t(m.variantsCurrentBadge)}
                      </span>
                    ) : controls || onSelectVariant ? (
                      <div className="inline-flex items-center justify-end gap-1.5">
                        {onSelectVariant ? (
                          <Button
                            aria-label={`${t(ux.variantSelectAction)} ${variantLabel}`}
                            data-variant-select-button={vm.id}
                            disabled={rowDisabled}
                            onClick={() => onSelectVariant(vm.id)}
                            size="compact"
                            tone="subtle"
                          >
                            {t(ux.variantSelectAction)}
                          </Button>
                        ) : null}
                        {controls && canUse ? (
                          <Button
                            aria-label={t(m.useModelNamed, {
                              name: accessibleVariantName,
                            })}
                            disabled={rowDisabled}
                            loading={switchingThis}
                            onClick={() => controls.onUseForAgents(variant)}
                            size="compact"
                            tone="primary"
                          >
                            {t(m.useModel)}
                          </Button>
                        ) : null}
                        {controls ? (
                          variant.status === "available" ? (
                            <Button
                              aria-label={t(m.downloadModel, {
                                name: accessibleVariantName,
                              })}
                              disabled={rowDisabled}
                              loading={requested === "download"}
                              onClick={() => controls.onDownload(vm.id)}
                              size="compact"
                              tone={isRecommendedPick ? "primary" : "subtle"}
                            >
                              <Icon icon={Download01Icon} size={12} />
                              {t(m.actionDownload)}
                            </Button>
                          ) : variant.status === "downloading" ? (
                            <Button
                              aria-label={t(m.cancelModel, {
                                name: accessibleVariantName,
                              })}
                              disabled={rowDisabled}
                              loading={requested === "cancel"}
                              onClick={() => controls.onCancel(vm.id)}
                              size="compact"
                              tone="ghost"
                            >
                              {t(commonMessages.cancel)}
                            </Button>
                          ) : variant.status === "idle" ? (
                            <Button
                              aria-label={t(m.loadModel, {
                                name: accessibleVariantName,
                              })}
                              disabled={rowDisabled}
                              loading={requested === "load"}
                              onClick={() => controls.onLoad(variant)}
                              size="compact"
                              tone="subtle"
                            >
                              {t(m.actionLoad)}
                            </Button>
                          ) : variant.status === "loaded" ? (
                            <Button
                              aria-label={t(m.unloadModel, {
                                name: accessibleVariantName,
                              })}
                              disabled={rowDisabled}
                              loading={requested === "unload"}
                              onClick={() => controls.onUnload(variant)}
                              size="compact"
                              tone="subtle"
                            >
                              {t(m.actionUnload)}
                            </Button>
                          ) : variant.status === "loading" ? (
                            <span className="text-[11px] text-app-info">
                              {t(m.statusLoading)}
                            </span>
                          ) : (
                            <span className="text-[11px] text-muted-foreground">
                              {t(m.statusUnavailable)}
                            </span>
                          )
                        ) : null}
                      </div>
                    ) : (
                      <span className="text-[11px] text-muted-foreground">
                        {variant.status}
                      </span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function ModelFacts({
  agents,
  boundAgentNames = [],
  disabled = false,
  entry,
  expanded = true,
  isLocalDesktop,
  onCancelEngineUpgrade,
  onPresetApplied,
  onSelectVariant,
  onUpdateDriver,
  onUpgradeEngine,
  staticMetrics,
  variantControls,
  variants,
  view,
}: {
  agents?: readonly TeamHubTenantAgent[];
  boundAgentNames?: readonly string[];
  disabled?: boolean;
  entry: ModelEntry;
  expanded?: boolean;
  isLocalDesktop?: boolean;
  onCancelEngineUpgrade?: () => void;
  onPresetApplied?: (event: ModelPresetAppliedEvent) => void;
  onSelectVariant?: (modelId: string) => void;
  onUpdateDriver?: () => void;
  onUpgradeEngine?: () => void;
  staticMetrics?: LocalModelStaticMetrics;
  variantControls?: VariantRowControls;
  variants?: readonly ModelEntry[];
  view: LocalModelsView;
}) {
  const t = useT();
  const isSimpleMode = useCheckupInterfaceMode()?.simple === true;
  const { model, status } = entry;
  // A stopped download holds only a partial file, so it reads like a model
  // not yet on the Computer.
  const onComputer = isModelOnComputer(model, status);
  // Until it runs, the figure is what loading needs, as the load check and
  // the info icon count it; once loaded, what it holds.
  const primaryMemBytes =
    status === "loaded" ? model.memory_bytes : requiredLoadBytes(model);
  const memorySize = formatGigabytes(primaryMemBytes, t);
  const contextK = contextThousands(model.context_tokens);

  // Architecture & MoE active fraction.
  const isMoe =
    model.architecture === "moe" || Boolean(model.active_parameters);
  const totalBillions = parseParameterBillions(model.parameters);
  const activeBillions = parseParameterBillions(model.active_parameters);
  const moeActiveRatio =
    isMoe &&
    totalBillions &&
    activeBillions &&
    totalBillions > 0 &&
    activeBillions <= totalBillions
      ? Math.min(
          100,
          Math.max(4, Math.round((activeBillions / totalBillions) * 100)),
        )
      : undefined;

  // Quantization spec & fidelity.
  const fidelity = quantFidelityMeta(model.quant_fidelity, t);
  const methodLabel = quantMethodLabel(model.quant_method, t);
  const hasCapabilities =
    (Array.isArray(model.capabilities) && model.capabilities.length > 0) ||
    model.vision;

  // Speed & quality metrics.
  const speedItems: ComparisonBarItem[] = [];
  const measuredPrefill = model.prompt_tokens_per_second;
  const measuredDecode = model.tokens_per_second;
  const estimatedDecode =
    measuredDecode === undefined
      ? model.estimated_tokens_per_second
      : undefined;
  const maxSpeed = Math.max(
    measuredPrefill ?? 0,
    measuredDecode ?? 0,
    estimatedDecode ?? 0,
    1,
  );
  if (measuredPrefill !== undefined && measuredPrefill > 0) {
    speedItems.push({
      colorVar: "var(--telemetry-kv)",
      displayValue: t(m.speedTokensPerSec, {
        value: formatTokensPerSec(measuredPrefill),
      }),
      id: "prefill",
      label: t(m.speedPrefill),
      max: maxSpeed,
      value: measuredPrefill,
    });
  }
  if (measuredDecode !== undefined && measuredDecode > 0) {
    speedItems.push({
      colorVar: "var(--telemetry-weights)",
      displayValue: t(m.speedTokensPerSec, {
        value: formatTokensPerSec(measuredDecode),
      }),
      id: "decode",
      label: t(m.speedDecode),
      max: maxSpeed,
      value: measuredDecode,
    });
  } else if (estimatedDecode !== undefined && estimatedDecode > 0) {
    speedItems.push({
      colorVar: "var(--telemetry-weights)",
      displayValue: t(m.speedEstimatedShort, {
        value: formatTokensPerSec(estimatedDecode),
      }),
      estimated: true,
      id: "estimated-decode",
      label: t(m.speedEstimatedDecode),
      max: Math.max(estimatedDecode, 100),
      value: estimatedDecode,
    });
  }

  const qualityItem: ComparisonBarItem | null =
    model.quality_score !== undefined && Number.isFinite(model.quality_score)
      ? {
          colorVar: "var(--telemetry-compute)",
          displayValue: t(m.qualityScoreValue, {
            score: Math.round(model.quality_score),
          }),
          id: "quality",
          label: t(m.qualityScoreLabel),
          max: 100,
          value: model.quality_score,
        }
      : null;

  const simpleFluency = isSimpleMode ? classifyModelFluency(entry, view) : null;
  const recReasons = isSimpleMode
    ? []
    : (model.recommendation_reasons ?? [])
        .map((reason) => recommendationReasonLabel(reason, t))
        .filter((label): label is string => Boolean(label));
  const deltas = isSimpleMode
    ? []
    : baselineDeltaChips(model.baseline_comparison, t);
  const showPerformanceSection = isSimpleMode
    ? Boolean(simpleFluency || qualityItem !== null)
    : speedItems.length > 0 ||
      qualityItem !== null ||
      recReasons.length > 0 ||
      deltas.length > 0;

  // Execution engine, offload & concurrency.
  const engineDisplay = engineNameCopy(model);
  const offloadText = offloadModeLabel(model.offload_mode, t);
  const hostRamBytes =
    model.host_ram_bytes && model.host_ram_bytes > 0 ? model.host_ram_bytes : 0;
  const isHybridOffload =
    model.offload_mode === "hybrid_gpu_ram" || hostRamBytes > 0;
  const showEngineSection =
    !isSimpleMode &&
    Boolean(
      engineDisplay ||
      model.engine_label ||
      offloadText ||
      hostRamBytes > 0 ||
      model.concurrency !== undefined ||
      model.concurrency_probing,
    );

  // Posture diff & degradation.
  const effectivePosture = model.effective_posture;
  const requestedPosture = model.requested_posture;
  const posturesDiffer =
    Boolean(effectivePosture && requestedPosture) &&
    (effectivePosture!.context_tokens !== requestedPosture!.context_tokens ||
      effectivePosture!.slots !== requestedPosture!.slots ||
      effectivePosture!.kv_cache_quant !== requestedPosture!.kv_cache_quant);
  const hasDegradationAlert = Boolean(
    model.degraded ||
    (model.oom_retries && model.oom_retries > 0) ||
    model.forced ||
    model.memory_pressure_warning,
  );
  const rawDegradationLabel = degradationReasonLabel(
    model.degradation_reason,
    t,
  );
  const degradationLabel =
    isSimpleMode &&
    (model.degradation_reason === "oom_retry" ||
      containsSimpleModeJargon(rawDegradationLabel))
      ? t(ux.simpleDegradationMemoryAdjusted)
      : rawDegradationLabel;
  const rawPressureCopy = pressureWarningCopy(model.memory_pressure_warning, t);
  const pressureCopy =
    isSimpleMode &&
    rawPressureCopy &&
    containsSimpleModeJargon(rawPressureCopy.detail)
      ? {
          detail: t(ux.simpleDegradationMemoryAdjusted),
          label: rawPressureCopy.label,
        }
      : rawPressureCopy;
  const showPostureSection = isSimpleMode
    ? hasDegradationAlert
    : Boolean(effectivePosture || requestedPosture || hasDegradationAlert);

  // Provenance.
  const safeSourceHref = safeModelSourceUrl(model.source_url);
  const rawDescriptionText = model.description?.trim();
  const descriptionText =
    isSimpleMode && containsSimpleModeJargon(rawDescriptionText)
      ? undefined
      : rawDescriptionText;
  const showProvenance = Boolean(
    descriptionText || model.publisher || model.license || safeSourceHref,
  );

  const showAnatomyMetaStrip = isSimpleMode
    ? Boolean(model.quant || fidelity || hasCapabilities)
    : Boolean(
        model.architecture ||
        model.active_parameters ||
        model.quant ||
        model.bits_per_weight ||
        fidelity ||
        methodLabel ||
        hasCapabilities,
      );

  return (
    <div className="space-y-4">
      <div
        // Two per line on a narrow card; one line with dividers once it fits.
        className={cn(
          "grid grid-cols-2 gap-y-4 @lg:gap-y-0 @lg:divide-x @lg:divide-border/60",
          model.parameters ? "@lg:grid-cols-4" : "@lg:grid-cols-3",
        )}
      >
        {model.parameters ? (
          <KeyFigure
            icon={BrainCircuitIcon}
            label={t(m.factParameters)}
            value={model.parameters}
          />
        ) : null}
        <KeyFigure
          icon={RamMemoryIcon}
          label={t(m.factMemory)}
          value={memorySize}
        />
        <KeyFigure
          icon={Download04Icon}
          label={t(onComputer ? m.factOnDisk : m.factDownload)}
          value={formatGigabytes(
            onComputer && model.storage && model.storage.disk_bytes > 0
              ? model.storage.disk_bytes
              : model.download_bytes,
            t,
          )}
        />
        <KeyFigure
          icon={BookOpenTextIcon}
          label={t(m.factContext)}
          value={
            contextK === undefined
              ? contextLabel(model.context_tokens, t)
              : t(m.postureContext, { thousands: contextK })
          }
        />
      </div>

      {expanded && showAnatomyMetaStrip ? (
        <div
          className="grid gap-3 rounded-xl border border-border/70 bg-card/70 px-3.5 py-3 @lg:grid-cols-2"
          data-model-anatomy-spec=""
        >
          <div className="space-y-2.5">
            {model.quant ? (
              <div>
                <span className="block text-[11px] font-medium text-muted-foreground">
                  {t(
                    isSimpleMode ? ux.simpleQualityHeading : m.quantSpecHeading,
                  )}
                </span>
                <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs">
                  <span
                    className={cn(
                      "rounded-md border border-border/80 bg-muted/65 px-2 py-0.5 text-[11px] font-medium text-foreground",
                      !isSimpleMode && "font-mono",
                    )}
                  >
                    {isSimpleMode
                      ? quantTierLabel(resolveQuantTier(model), t)
                      : model.bits_per_weight
                        ? `${model.quant} · ${t(m.quantBpw, { bpw: model.bits_per_weight.toFixed(2) })}`
                        : model.quant}
                  </span>
                  {!isSimpleMode && methodLabel ? (
                    <span className="town-badge town-badge-neutral">
                      {methodLabel}
                    </span>
                  ) : null}
                  {fidelity ? (
                    <span className="inline-flex items-center gap-1.5 text-[11px] text-muted-foreground">
                      <FidelityPips level={fidelity.level} />
                      <span>{fidelity.label}</span>
                    </span>
                  ) : null}
                </div>
              </div>
            ) : null}

            {!isSimpleMode &&
            isMoe &&
            model.active_parameters &&
            model.parameters ? (
              <div data-moe-active-bar="">
                <div className="flex items-baseline justify-between gap-2 text-[11px]">
                  <span className="font-medium text-foreground">
                    {t(m.archMoeSummary, {
                      active: model.active_parameters,
                      total: model.parameters,
                    })}
                  </span>
                  <span className="text-muted-foreground">
                    {t(m.archActiveRatio, { active: model.active_parameters })}
                  </span>
                </div>
                {moeActiveRatio !== undefined ? (
                  <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-muted">
                    <div
                      className="h-full rounded-full transition-[width] duration-200 motion-reduce:transition-none"
                      style={{
                        backgroundColor: "var(--telemetry-weights)",
                        width: `${moeActiveRatio}%`,
                      }}
                    />
                  </div>
                ) : null}
              </div>
            ) : !isSimpleMode && model.architecture === "dense" ? (
              <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <span className="town-badge town-badge-neutral">
                  {t(m.archDense)}
                </span>
              </div>
            ) : null}
          </div>

          {hasCapabilities ? (
            <div>
              <span className="block text-[11px] font-medium text-muted-foreground">
                {t(m.capabilitiesHeading)}
              </span>
              <CapabilityMatrix
                ariaLabel={t(m.capabilitiesHeading)}
                capabilities={model.capabilities}
                className="mt-1.5"
                labels={{
                  coding: t(m.capabilityCoding),
                  multilingual: t(m.capabilityMultilingual),
                  reasoning: t(m.capabilityReasoning),
                  tool_use: t(m.capabilityTools),
                  vision: t(m.capabilityVision),
                }}
                vision={model.vision}
              />
            </div>
          ) : null}
        </div>
      ) : null}

      {expanded && (showPerformanceSection || showEngineSection) ? (
        <div className="grid gap-3 @lg:grid-cols-2">
          {showPerformanceSection ? (
            <div
              className="space-y-2.5 rounded-xl border border-border/70 bg-card/70 px-3.5 py-3"
              data-model-performance=""
            >
              <span className="block text-xs font-medium text-foreground">
                {t(m.performanceHeading)}
              </span>
              {isSimpleMode ? (
                simpleFluency ? (
                  <div className="pt-0.5">
                    <FluencyRatingBadge entry={entry} view={view} />
                  </div>
                ) : null
              ) : speedItems.length > 0 ? (
                <ComparisonBar compact items={speedItems} />
              ) : null}
              {qualityItem ? (
                <ComparisonBar compact items={[qualityItem]} />
              ) : null}
              {deltas.length > 0 ? (
                <div className="flex flex-wrap gap-1.5 pt-0.5">
                  {deltas.map((delta) => (
                    <span
                      className="rounded-sm border border-border/60 bg-muted/50 px-1.5 py-0.5 font-mono text-[10px] tabular-nums text-foreground"
                      key={delta}
                    >
                      {delta}
                    </span>
                  ))}
                </div>
              ) : null}
              {recReasons.length > 0 ? (
                <div className="border-t border-border/50 pt-2">
                  <span className="block text-[11px] text-muted-foreground">
                    {t(m.recommendationReasonsHeading)}
                  </span>
                  <div className="mt-1 flex flex-wrap gap-1">
                    {recReasons.map((reason) => (
                      <span
                        className="town-badge town-badge-neutral"
                        key={reason}
                      >
                        {reason}
                      </span>
                    ))}
                  </div>
                </div>
              ) : null}
            </div>
          ) : null}

          {showEngineSection ? (
            <div
              className="space-y-2.5 rounded-xl border border-border/70 bg-card/70 px-3.5 py-3"
              data-model-engine-placement=""
            >
              <span className="inline-flex items-center gap-1.5 text-xs font-medium text-foreground">
                <Icon
                  className="text-muted-foreground"
                  icon={CpuIcon}
                  size={13}
                />
                {t(m.engineAndOffloadHeading)}
              </span>
              <div className="flex flex-wrap items-center gap-1.5 text-xs">
                {engineDisplay ? (
                  <span className="rounded-md border border-border/70 bg-muted/60 px-2 py-0.5 font-mono text-[11px] font-medium text-foreground">
                    {engineDisplay}
                  </span>
                ) : null}
                {offloadText ? (
                  <span className="town-badge town-badge-neutral">
                    {offloadText}
                  </span>
                ) : null}
                {model.concurrency_probing ? (
                  <StatusPill tone="info">{t(m.concurrencyProbing)}</StatusPill>
                ) : model.concurrency !== undefined && model.concurrency > 0 ? (
                  <span className="town-badge town-badge-neutral tabular-nums">
                    {t(m.concurrencySlots, { count: model.concurrency })}
                  </span>
                ) : null}
              </div>
              {model.engine_label && model.engine_label !== engineDisplay ? (
                <p className="text-[11px] text-muted-foreground">
                  {model.engine_label}
                </p>
              ) : null}
              {isHybridOffload && hostRamBytes > 0 ? (
                <div data-hybrid-offload-bar="">
                  <SegmentedBar
                    ariaLabel={t(m.offloadHybridGpuRam)}
                    formatValue={(bytes) => formatGigabytes(bytes, t)}
                    segments={[
                      {
                        colorVar: "var(--telemetry-weights)",
                        id: "vram",
                        interactive: false,
                        label: t(m.offloadVramLabel),
                        value: primaryMemBytes,
                      },
                      {
                        colorVar: "var(--telemetry-kv)",
                        id: "host-ram",
                        interactive: false,
                        label: t(m.offloadHostRamLabel),
                        value: hostRamBytes,
                      },
                    ]}
                    showLegend
                    size="sm"
                    total={primaryMemBytes + hostRamBytes}
                  />
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      {expanded && showPostureSection ? (
        <div
          className={cn(
            "rounded-xl border px-3.5 py-3 text-xs",
            hasDegradationAlert
              ? "border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)]/45"
              : "border-border/70 bg-card/70",
          )}
          data-model-posture-diff=""
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
              {hasDegradationAlert ? (
                <Icon
                  className="text-app-warning"
                  icon={Alert02Icon}
                  size={13}
                />
              ) : null}
              {t(m.postureHeading)}
            </span>
            <div className="flex flex-wrap items-center gap-1.5">
              {model.degraded ? (
                <StatusPill tone="warning">
                  {t(m.postureDegradedBadge)}
                </StatusPill>
              ) : null}
              {model.oom_retries && model.oom_retries > 0 ? (
                <StatusPill tone="warning">
                  {isSimpleMode
                    ? t(ux.simpleMemoryAdjustedBadge)
                    : t(m.postureOomRetriesBadge, { count: model.oom_retries })}
                </StatusPill>
              ) : null}
              {model.forced ? (
                <StatusPill tone="warning">
                  {t(m.postureForcedBadge)}
                </StatusPill>
              ) : null}
              {pressureCopy ? (
                <StatusPill
                  tone={
                    model.memory_pressure_warning?.level === "high"
                      ? "danger"
                      : "warning"
                  }
                >
                  {pressureCopy.label}
                </StatusPill>
              ) : null}
            </div>
          </div>

          {!isSimpleMode && (effectivePosture || requestedPosture) ? (
            <div className="mt-2 grid gap-2 sm:grid-cols-2">
              {effectivePosture ? (
                <div className="rounded-lg bg-background/70 px-2.5 py-1.5">
                  <span className="block text-[10px] text-muted-foreground">
                    {t(m.postureEffectiveLabel)}
                  </span>
                  <span className="font-mono text-xs tabular-nums text-foreground">
                    {formatPostureFull(effectivePosture, t)}
                  </span>
                </div>
              ) : null}
              {requestedPosture && (posturesDiffer || !effectivePosture) ? (
                <div className="rounded-lg bg-background/70 px-2.5 py-1.5">
                  <span className="block text-[10px] text-muted-foreground">
                    {t(m.postureRequestedLabel)}
                  </span>
                  <span className="font-mono text-xs tabular-nums text-muted-foreground">
                    {formatPostureFull(requestedPosture, t)}
                  </span>
                </div>
              ) : null}
            </div>
          ) : null}

          {degradationLabel || pressureCopy ? (
            <p className="mt-2 text-[11px] leading-relaxed text-muted-foreground">
              {[degradationLabel, pressureCopy?.detail]
                .filter(Boolean)
                .join(" · ")}
            </p>
          ) : null}
        </div>
      ) : null}

      {expanded && onComputer && boundAgentNames.length > 0 ? (
        <div
          className="flex flex-wrap items-center gap-2 rounded-xl border border-border/70 bg-card/70 px-3.5 py-2.5 text-xs"
          data-model-bound-agents=""
        >
          <span className="inline-flex items-center gap-1.5 font-medium text-muted-foreground">
            <Icon icon={BotIcon} size={13} />
            {t(m.usedByHeading)}
          </span>
          <div className="flex flex-wrap items-center gap-1.5">
            {boundAgentNames.map((agentName) => (
              <span className="town-badge town-badge-neutral" key={agentName}>
                {agentName}
              </span>
            ))}
          </div>
        </div>
      ) : null}

      {expanded && !isSimpleMode && view.viewer_is_owner && model.storage ? (
        <ModelStorageBreakdown
          ariaLabel={t(m.modelStorageHeading)}
          copiedLabel={t(m.modelStorageCopiedPath)}
          copyFailedLabel={t(commonMessages.copyFailed)}
          copyPathLabel={t(m.modelStorageCopyPath)}
          dir={model.storage.dir}
          diskBytes={model.storage.disk_bytes}
          files={model.storage.files}
          formatBytes={(bytes) => formatGigabytes(bytes, t)}
          headingLabel={t(m.modelStorageHeading)}
          missingLabel={t(m.modelStorageMissing)}
          primaryPath={model.storage.primary_path}
          roleLabels={{
            mmproj: t(m.modelStorageRoleMmproj),
            other: t(m.modelStorageRoleOther),
            weights: t(m.modelStorageRoleWeights),
          }}
          sharedLabel={t(m.modelStorageShared)}
          viewerIsOwner={view.viewer_is_owner}
        />
      ) : null}

      {expanded && variants && variants.length > 1 ? (
        <VariantComparisonTable
          controls={variantControls}
          defaultModelId={model.id}
          disabled={disabled}
          isSimpleMode={isSimpleMode}
          onSelectVariant={onSelectVariant}
          t={t}
          variants={variants}
          view={view}
        />
      ) : null}

      {expanded && onComputer ? (
        <ModelRuntimePresetsPanel
          disabled={disabled}
          entry={entry}
          isLocalDesktop={isLocalDesktop}
          isSimpleMode={isSimpleMode}
          key={model.id}
          onPresetApplied={onPresetApplied}
          readOnly={!view.viewer_is_owner}
        />
      ) : null}

      {onComputer && staticMetrics ? (
        <LocalModelPerformanceSection agents={agents} metrics={staticMetrics} />
      ) : null}

      <LocalModelEngineUpgradeSection
        disabled={disabled}
        entry={entry}
        onCancelEngineUpgrade={onCancelEngineUpgrade}
        onUpdateDriver={onUpdateDriver}
        onUpgradeEngine={onUpgradeEngine}
        view={view}
      />

      {expanded && showProvenance ? (
        <footer
          className="space-y-1.5 border-t border-border/50 pt-3 text-xs text-muted-foreground"
          data-model-provenance=""
        >
          {descriptionText ? (
            <p className="leading-relaxed text-foreground/85">
              {descriptionText}
            </p>
          ) : null}
          {model.publisher || model.license || safeSourceHref ? (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px]">
              {model.publisher ? (
                <span>
                  <span className="text-muted-foreground/80">
                    {t(m.provenancePublisher)}:
                  </span>{" "}
                  <span className="font-medium text-foreground/90">
                    {model.publisher}
                  </span>
                </span>
              ) : null}
              {model.license ? (
                <span>
                  <span className="text-muted-foreground/80">
                    {t(m.provenanceLicense)}:
                  </span>{" "}
                  <span className="font-medium text-foreground/90">
                    {model.license}
                  </span>
                </span>
              ) : null}
              {safeSourceHref ? (
                <a
                  className="inline-flex items-center gap-1 font-medium text-foreground underline underline-offset-2 transition-colors hover:text-app-info"
                  href={safeSourceHref}
                  rel="noopener noreferrer"
                  target="_blank"
                >
                  <span>{t(m.provenanceSourceLink)}</span>
                  <Icon icon={LinkSquare02Icon} size={11} />
                </a>
              ) : null}
            </div>
          ) : null}
        </footer>
      ) : null}
    </div>
  );
}

function PoolBar({
  colorOf,
  pool,
  view,
}: {
  colorOf: (holderId: string) => string;
  pool: LocalModelPool;
  view: LocalModelsView;
}) {
  const t = useT();
  const label = poolLabel(view, pool, t);
  // used_bytes is the device's real use; on a shared card other processes
  // hold memory that no holder accounts for.
  const otherBytes = poolOtherBytes(pool);
  const unaccountedBytes = poolUnaccountedBytes(pool);
  const width = (bytes: number) =>
    `${pool.total_bytes ? Math.min(100, (bytes / pool.total_bytes) * 100) : 0}%`;
  return (
    <div className="flex min-h-10 items-center gap-3 py-2 text-sm">
      <span className="w-28 shrink-0 text-xs font-medium text-muted-foreground">
        {pool.kind === "gpu"
          ? t(m.gpuIndex, { index: String(pool.gpu_index) })
          : label}
      </span>
      <span
        aria-label={t(m.poolInUse, {
          pool: label,
          total: formatGigabytes(pool.total_bytes, t),
          used: formatGigabytes(pool.used_bytes, t),
        })}
        className="flex h-2 min-w-0 flex-1 overflow-hidden rounded-full bg-muted"
        role="img"
      >
        {(Array.isArray(pool.holders) ? pool.holders : [])
          .filter((holder) => holder && holder.bytes > 0)
          .map((holder) => (
            <span
              className={cn(
                "h-full border-r-2 border-card last:border-r-0",
                colorOf(holder.id),
              )}
              key={holder.id}
              style={{ width: width(holder.bytes) }}
              title={`${holder.name} · ${formatGigabytes(holder.bytes, t)}`}
            />
          ))}
        {otherBytes ? (
          <span
            className="h-full bg-muted-foreground/30"
            style={{ width: width(otherBytes) }}
            title={t(m.otherAppsSize, {
              size: formatGigabytes(otherBytes, t),
            })}
          />
        ) : null}
        {unaccountedBytes ? (
          <span
            className="h-full bg-muted-foreground/15"
            style={{ width: width(unaccountedBytes) }}
            title={t(m.systemAndEngineSize, {
              size: formatGigabytes(unaccountedBytes, t),
            })}
          />
        ) : null}
      </span>
      <span className="w-24 shrink-0 text-right text-xs whitespace-nowrap tabular-nums text-muted-foreground">
        {t(m.memoryFree, { free: formatGigabytes(poolFreeBytes(pool), t) })}
      </span>
    </div>
  );
}

/** Memory and hardware of one Computer, for people who want the numbers. */
export function AdvancedDialog({
  footerSlot,
  onClose,
  view,
}: {
  footerSlot?: ReactNode;
  onClose: () => void;
  view: LocalModelsView;
}) {
  const t = useT();
  const host = view.computer?.host;
  const pools = Array.isArray(view.pools) ? view.pools : [];
  const gpus = Array.isArray(host?.gpus) ? host.gpus : [];
  type PoolHolder = LocalModelPool["holders"][number];
  const seenHolderIds = new Set<string>();
  const models: PoolHolder[] = [];
  const components: PoolHolder[] = [];
  let hasOtherApps = false;
  let hasUnaccounted = false;
  for (const pool of pools) {
    if (!pool) continue;
    if (poolOtherBytes(pool) > 0) hasOtherApps = true;
    if (poolUnaccountedBytes(pool) > 0) hasUnaccounted = true;
    const holders = Array.isArray(pool.holders) ? pool.holders : [];
    for (const holder of holders) {
      if (!holder || seenHolderIds.has(holder.id)) continue;
      seenHolderIds.add(holder.id);
      if (holder.kind === "model") models.push(holder);
      else components.push(holder);
    }
  }
  const colorOf = (holderId: string) => {
    const index = models.findIndex((holder) => holder.id === holderId);
    return index < 0
      ? componentColor
      : segmentColors[index % segmentColors.length]!;
  };

  return (
    <ModalDialog
      closeOnBackdrop
      onClose={onClose}
      size="md"
      title={t(m.detailsOf, { name: view.computer.display_name })}
    >
      <div className="space-y-5 px-5 py-4">
        {pools.length ? (
          <section>
            <h3 className="mb-2 text-xs font-medium text-muted-foreground">
              {t(m.factMemory)}
            </h3>
            <div className="divide-y divide-border/50 rounded-2xl bg-muted/35 px-3.5">
              {pools.map((pool) => (
                <PoolBar
                  colorOf={colorOf}
                  key={pool.id}
                  pool={pool}
                  view={view}
                />
              ))}
            </div>
            {seenHolderIds.size > 0 || hasOtherApps || hasUnaccounted ? (
              <p className="mt-2.5 flex flex-wrap gap-x-3.5 gap-y-1 px-0.5 text-xs text-muted-foreground">
                {[...models, ...components].map((holder) => (
                  <span className="flex items-center gap-1.5" key={holder.id}>
                    <span
                      aria-hidden
                      className={cn(
                        "size-1.5 rounded-full",
                        colorOf(holder.id),
                      )}
                    />
                    {holder.name}
                  </span>
                ))}
                {hasOtherApps ? (
                  <span className="flex items-center gap-1.5">
                    <span
                      aria-hidden
                      className="size-1.5 rounded-full bg-muted-foreground/30"
                    />
                    {t(m.otherApps)}
                  </span>
                ) : null}
                {hasUnaccounted ? (
                  <span className="flex items-center gap-1.5">
                    <span
                      aria-hidden
                      className="size-1.5 rounded-full bg-muted-foreground/15"
                    />
                    {t(m.systemAndEngine)}
                  </span>
                ) : null}
              </p>
            ) : null}
          </section>
        ) : null}
        {host ? (
          <section>
            <h3 className="mb-2 text-xs font-medium text-muted-foreground">
              {t(m.hardware)}
            </h3>
            <div className="rounded-2xl bg-muted/35 px-3.5">
              {host.os_label ? (
                <Fact bordered={false} label={t(m.factSystem)}>
                  {host.os_label}
                </Fact>
              ) : null}
              <Fact bordered={Boolean(host.os_label)} label={t(m.factMemory)}>
                {formatGigabytes(host.ram_total_bytes, t)}
              </Fact>
              {gpus.map((gpu) => (
                <Fact
                  key={gpu.index}
                  label={t(m.gpuIndex, { index: String(gpu.index) })}
                >
                  {gpu.name} · {formatGigabytes(gpu.total_bytes, t)}
                </Fact>
              ))}
              <Fact label={t(m.factFreeDisk)}>
                {formatGigabytes(host.disk_free_bytes, t)}
              </Fact>
            </div>
          </section>
        ) : null}
        {footerSlot}
      </div>
    </ModalDialog>
  );
}
