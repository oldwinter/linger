import { WifiDisconnected01Icon } from "@hugeicons/core-free-icons";
import {
  type RefObject,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

import { Icon } from "@/components/ui/icon";
import { formatCompactMeasuredSpeed } from "@/features/local-models/locmodel-ux-lingerx/fluency-rating";
import { formatGigabytes } from "@/features/local-models/local-models-rules";
import {
  CapabilityMatrix,
  type CapabilityLabels,
  type CapabilitySlotId,
} from "@/features/local-models/viz/capability-matrix";
import { useInterfaceMode } from "@/features/rooms/interface-mode/workspace-context";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  formatCompactTokenCount,
  type ModelDetailFitKind,
  type ModelDetailFitTone,
  type ModelDetailMetadata,
  type ModelDetailReadinessKind,
} from "./model-detail-metadata";
import {
  computeModelDetailCardPosition,
  isCoarseOrNoHoverDevice,
  MODEL_DETAIL_CARD_WIDTH_PX,
  type ModelDetailCardPosition,
} from "./model-detail-positioning";
import { modelPickerUxMessages as m } from "./model-picker-ux-lingerx.messages";

const FIT_BADGE_CLASSES: Readonly<Record<ModelDetailFitTone, string>> = {
  amber:
    "border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] text-app-warning",
  green:
    "border-[var(--app-status-success-border)] bg-[var(--app-status-success-surface)] text-app-success",
  red: "border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] text-app-danger",
};

const FIT_DOT_CLASSES: Readonly<Record<ModelDetailFitTone, string>> = {
  amber: "bg-[var(--app-status-warning-text)]",
  green: "bg-[var(--app-status-success-text)]",
  red: "bg-[var(--app-status-danger-text)]",
};

function readinessLabel(kind: ModelDetailReadinessKind, t: Translate): string {
  switch (kind) {
    case "ready":
      return t(m.readinessReady);
    case "starting":
      return t(m.readinessStarting);
    case "downloading":
      return t(m.readinessDownloading);
    case "needs_download":
      return t(m.readinessNeedsDownload);
    case "needs_attention":
      return t(m.readinessNeedsAttention);
    case "unavailable":
      return t(m.readinessUnavailable);
    case "gateway":
      return t(m.readinessGateway);
    case "offline":
      return t(m.readinessOffline);
    case "cloud":
      return t(m.readinessCloud);
  }
}

function fitLabel(kind: ModelDetailFitKind, t: Translate): string {
  switch (kind) {
    case "comfortable":
      return t(m.fitComfortable);
    case "tight":
      return t(m.fitTight);
    case "too_large":
      return t(m.fitTooLarge);
  }
}

function simpleFluencyLabel(
  tier: NonNullable<ModelDetailMetadata["fluency"]>["tier"],
  t: Translate,
): string | null {
  switch (tier) {
    case "silky":
      return t(m.fluencySilky);
    case "smooth":
      return t(m.fluencySmooth);
    case "moderate":
      return t(m.fluencyModerate);
    case "strained":
      return t(m.fluencyStrained);
    case "too_large":
      return null;
  }
}

function capabilityLabel(slot: CapabilitySlotId, t: Translate): string {
  switch (slot) {
    case "vision":
      return t(m.capabilityVision);
    case "tool_use":
      return t(m.capabilityTools);
    case "reasoning":
      return t(m.capabilityReasoning);
    case "coding":
      return t(m.capabilityCoding);
    case "multilingual":
      return t(m.capabilityMultilingual);
  }
}

interface TelemetryRow {
  readonly key: string;
  readonly label: string;
  readonly value: string;
}

function buildExpertTelemetryRows(
  detail: ModelDetailMetadata,
  t: Translate,
): TelemetryRow[] {
  const rows: TelemetryRow[] = [];

  if (detail.contextWindow !== undefined) {
    const compact = formatCompactTokenCount(detail.contextWindow);
    if (compact) {
      rows.push({
        key: "context",
        label: t(m.metricContext),
        value: compact,
      });
    }
  }

  if (detail.maxOutputTokens !== undefined) {
    const compact = formatCompactTokenCount(detail.maxOutputTokens);
    if (compact) {
      rows.push({
        key: "max-output",
        label: t(m.metricMaxOutput),
        value: compact,
      });
    }
  }

  if (detail.parameters) {
    const base = detail.activeParameters
      ? t(m.valueActiveParams, {
          active: detail.activeParameters,
          total: detail.parameters,
        })
      : detail.parameters;
    const archSuffix =
      detail.architecture === "moe"
        ? ` · ${t(m.valueArchMoe)}`
        : detail.architecture === "dense"
          ? ` · ${t(m.valueArchDense)}`
          : "";
    rows.push({
      key: "scale",
      label: t(m.metricScale),
      value: `${base}${archSuffix}`,
    });
  }

  if (detail.quant || detail.bitsPerWeight !== undefined) {
    const bpw =
      detail.bitsPerWeight !== undefined
        ? detail.bitsPerWeight.toFixed(1).replace(/\.0$/, "")
        : undefined;
    const value =
      detail.quant && bpw
        ? t(m.valueQuantWithBpw, { bpw, quant: detail.quant })
        : detail.quant
          ? detail.quant
          : t(m.valueBpwOnly, { bpw: bpw! });
    rows.push({
      key: "precision",
      label: t(m.metricPrecision),
      value,
    });
  }

  if (detail.memoryBytes !== undefined) {
    const mem = formatGigabytes(detail.memoryBytes, t);
    const value =
      detail.hostRamBytes !== undefined
        ? t(m.valueMemoryWithHostRam, {
            hostRam: formatGigabytes(detail.hostRamBytes, t),
            memory: mem,
          })
        : detail.totalHostRamBytes !== undefined
          ? t(m.valueMemoryWithTotalRam, {
              memory: mem,
              totalRam: formatGigabytes(detail.totalHostRamBytes, t),
            })
          : mem;
    rows.push({
      key: "memory",
      label: t(m.metricMemory),
      value,
    });
  }

  if (detail.measuredTokPerSec !== undefined) {
    rows.push({
      key: "speed",
      label: t(m.metricSpeed),
      value: t(m.valueMeasuredSpeed, {
        value: formatCompactMeasuredSpeed(detail.measuredTokPerSec),
      }),
    });
  } else if (detail.estimatedTokPerSec !== undefined) {
    rows.push({
      key: "speed",
      label: t(m.metricSpeed),
      value: t(m.valueEstimatedSpeed, {
        value: formatCompactMeasuredSpeed(detail.estimatedTokPerSec),
      }),
    });
  }

  if (detail.effectivePosture && detail.effectivePosture.context_tokens > 0) {
    const ctx = formatCompactTokenCount(detail.effectivePosture.context_tokens);
    const slots = detail.effectivePosture.slots;
    rows.push({
      key: "posture",
      label: t(m.metricPosture),
      value:
        slots > 1
          ? t(m.valuePostureSummary, { context: ctx, slots })
          : t(m.valuePostureSingleSlot, { context: ctx }),
    });
  }

  const sourceParts: string[] = [];
  if (detail.engineDisplayName) sourceParts.push(detail.engineDisplayName);
  if (detail.localBackend && detail.localBackend !== detail.engineDisplayName) {
    sourceParts.push(detail.localBackend);
  }
  if (detail.link === "api") sourceParts.push(t(m.valueLinkApi));
  else if (detail.link === "subscription") {
    sourceParts.push(t(m.valueLinkSubscription));
  }
  if (detail.ownedBy && !sourceParts.includes(detail.ownedBy)) {
    sourceParts.push(detail.ownedBy);
  }
  if (sourceParts.length > 0) {
    rows.push({
      key: "source",
      label: t(m.metricSource),
      value: sourceParts.join(" · "),
    });
  }

  if (detail.reasoningEfforts && detail.reasoningEfforts.length > 0) {
    rows.push({
      key: "reasoning",
      label: t(m.metricReasoning),
      value: t(m.valueReasoningLevels, {
        count: detail.reasoningEfforts.length,
      }),
    });
  } else if (detail.reasoningSupported) {
    rows.push({
      key: "reasoning",
      label: t(m.metricReasoning),
      value: t(m.valueReasoningSupported),
    });
  }

  return rows;
}

export interface ModelDetailHoverCardProps {
  readonly anchorEl: HTMLElement | null;
  readonly detail: ModelDetailMetadata | null;
  /** Optional explicit override for isolated previews/tests; defaults to active workspace interface mode. */
  readonly interfaceMode?: "simple" | "expert";
  /** Re-runs positioning when the anchor popup moves or a row is re-hovered. */
  readonly layoutKey?: string;
  readonly popupRef: RefObject<HTMLDivElement | null>;
  readonly portalRoot: Element;
  readonly supportsPopover: boolean;
}

/**
 * Top-layer sibling hover/focus capability card for the chat Model Picker.
 * Renders via `popover="manual"` with `pointer-events-none` into the same
 * `portalRoot` as `ChatModelPopup`, flipping right -> left -> hidden cleanly
 * across desktop and mobile viewports.
 */
export function ModelDetailHoverCard({
  anchorEl,
  detail,
  interfaceMode,
  layoutKey,
  popupRef,
  portalRoot,
  supportsPopover,
}: ModelDetailHoverCardProps) {
  const t = useT();
  const workspaceMode = useInterfaceMode();
  const isSimple =
    interfaceMode !== undefined
      ? interfaceMode === "simple"
      : workspaceMode?.simple === true;

  const cardRef = useRef<HTMLDivElement>(null);
  const [coords, setCoords] = useState<ModelDetailCardPosition | null>(null);

  useLayoutEffect(() => {
    if (!detail || isCoarseOrNoHoverDevice()) {
      setCoords(null);
      return;
    }

    const place = () => {
      const popup = popupRef.current;
      if (!popup || isCoarseOrNoHoverDevice()) {
        setCoords(null);
        return;
      }
      const popupRect = popup.getBoundingClientRect();
      if (popupRect.width === 0 && popupRect.height === 0) {
        setCoords(null);
        return;
      }
      const anchorRect = anchorEl?.getBoundingClientRect() ?? null;
      const cardHeight = cardRef.current?.offsetHeight;
      const next = computeModelDetailCardPosition({
        anchorRect,
        cardHeight,
        popupRect,
        viewportHeight: window.innerHeight,
        viewportWidth: window.innerWidth,
      });
      setCoords((current) => {
        if (!next && !current) return current;
        if (
          next &&
          current &&
          current.left === next.left &&
          current.top === next.top &&
          current.side === next.side &&
          current.maxHeight === next.maxHeight
        ) {
          return current;
        }
        return next;
      });
    };

    place();
    window.addEventListener("resize", place);
    const popup = popupRef.current;
    const observer =
      popup && typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => place())
        : null;
    if (popup && observer) {
      observer.observe(popup);
    }
    return () => {
      window.removeEventListener("resize", place);
      observer?.disconnect();
    };
  }, [anchorEl, detail, isSimple, layoutKey, popupRef]);

  // Refine vertical clamp once the card mounts and reports its measured height.
  useLayoutEffect(() => {
    const card = cardRef.current;
    const popup = popupRef.current;
    if (!card || !popup || !coords || !detail) return;
    const measuredHeight = card.offsetHeight;
    if (measuredHeight <= 0) return;
    const next = computeModelDetailCardPosition({
      anchorRect: anchorEl?.getBoundingClientRect() ?? null,
      cardHeight: measuredHeight,
      popupRect: popup.getBoundingClientRect(),
      viewportHeight: window.innerHeight,
      viewportWidth: window.innerWidth,
    });
    if (
      next &&
      (next.top !== coords.top ||
        next.left !== coords.left ||
        next.side !== coords.side ||
        next.maxHeight !== coords.maxHeight)
    ) {
      setCoords(next);
    }
  }, [anchorEl, coords, detail, popupRef]);

  useLayoutEffect(() => {
    const card = cardRef.current;
    if (!supportsPopover || !card || !coords || !detail) return;
    if (card.isConnected) {
      try {
        card.showPopover();
      } catch {
        // Ignore InvalidStateError if already open or unsupported in jsdom.
      }
    }
    return () => {
      try {
        card.hidePopover();
      } catch {
        // Ignore InvalidStateError when already closed or detached.
      }
    };
  }, [coords, detail, supportsPopover]);

  const capabilityLabels = useMemo<CapabilityLabels>(
    () => ({
      coding: t(m.capabilityCoding),
      multilingual: t(m.capabilityMultilingual),
      reasoning: t(m.capabilityReasoning),
      tool_use: t(m.capabilityTools),
      vision: t(m.capabilityVision),
    }),
    [t],
  );

  const expertRows = useMemo(
    () => (detail && !isSimple ? buildExpertTelemetryRows(detail, t) : []),
    [detail, isSimple, t],
  );

  if (!detail || !coords) return null;

  const title = isSimple
    ? detail.simpleName ||
      t(
        detail.sourceKind === "local"
          ? m.simpleFallbackModelName
          : m.simpleFallbackCloudModelName,
      )
    : detail.expertName;
  const readiness = readinessLabel(detail.readinessKind, t);
  const simpleFluency =
    isSimple && detail.fluency
      ? simpleFluencyLabel(detail.fluency.tier, t)
      : null;

  const warningChips: string[] = [];
  if (!isSimple) {
    if (detail.degraded) warningChips.push(t(m.valueDegraded));
    if (detail.memoryPressureLevel === "high") {
      warningChips.push(t(m.valueMemoryPressureHigh));
    } else if (detail.memoryPressureLevel === "soft") {
      warningChips.push(t(m.valueMemoryPressureSoft));
    }
    if (detail.offloadMode === "hybrid_gpu_ram") {
      warningChips.push(t(m.valueHybridOffload));
    } else if (detail.offloadMode === "cpu") {
      warningChips.push(t(m.valueCpuOffload));
    }
  }

  return createPortal(
    <div
      aria-hidden="true"
      className="pointer-events-none fixed m-0 overflow-hidden rounded-xl border border-border bg-popover px-3 py-2.5 text-foreground shadow-lg"
      data-fit-tone={detail.fitTone}
      data-interface-mode={isSimple ? "simple" : "expert"}
      data-model-detail-id={detail.id}
      data-side={coords.side}
      data-testid="model-detail-hover-card"
      popover={supportsPopover ? "manual" : undefined}
      ref={cardRef}
      style={{
        inset: "auto",
        left: coords.left,
        maxHeight: coords.maxHeight,
        top: coords.top,
        width: MODEL_DETAIL_CARD_WIDTH_PX,
        zIndex: 105,
      }}
    >
      <ModelDetailCardContent
        capabilityLabels={capabilityLabels}
        detail={detail}
        expertRows={expertRows}
        isSimple={isSimple}
        readiness={readiness}
        simpleFluency={simpleFluency}
        title={title}
        warningChips={warningChips}
      />
    </div>,
    portalRoot,
  );
}

function ModelDetailCardContent({
  capabilityLabels,
  detail,
  expertRows,
  isSimple,
  readiness,
  simpleFluency,
  title,
  warningChips,
}: {
  readonly capabilityLabels: CapabilityLabels;
  readonly detail: ModelDetailMetadata;
  readonly expertRows: readonly TelemetryRow[];
  readonly isSimple: boolean;
  readonly readiness: string;
  readonly simpleFluency: string | null;
  readonly title: string;
  readonly warningChips: readonly string[];
}) {
  const t = useT();
  return (
    <>
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="truncate text-[13px] font-semibold leading-snug text-foreground">
            {title}
          </div>
          {!isSimple && detail.id && detail.id !== title ? (
            <div className="mt-0.5 truncate font-mono text-[10px] leading-tight text-muted-foreground">
              {detail.id}
            </div>
          ) : null}
        </div>
        <span
          className={cn(
            "inline-flex shrink-0 items-center gap-1 rounded-full border px-1.5 py-0.5 text-[10px] font-medium leading-none",
            detail.offline
              ? "border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] text-app-warning"
              : "border-border bg-muted/60 text-muted-foreground",
          )}
        >
          {detail.offline ? (
            <Icon icon={WifiDisconnected01Icon} size={11} />
          ) : null}
          <span>{readiness}</span>
        </span>
      </div>

      {detail.fitTone && detail.fitKind ? (
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          <span
            className={cn(
              "inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium leading-none",
              FIT_BADGE_CLASSES[detail.fitTone],
            )}
            data-testid="model-detail-fit-badge"
          >
            <span
              className={cn(
                "size-1.5 shrink-0 rounded-full",
                FIT_DOT_CLASSES[detail.fitTone],
              )}
            />
            <span>{fitLabel(detail.fitKind, t)}</span>
          </span>
          {simpleFluency ? (
            <span className="inline-flex items-center rounded-full border border-border bg-muted/50 px-2 py-0.5 text-[11px] font-medium leading-none text-muted-foreground">
              {simpleFluency}
            </span>
          ) : null}
          {detail.bestForHost ? (
            <span className="inline-flex items-center rounded-full border border-border bg-muted/50 px-2 py-0.5 text-[11px] font-medium leading-none text-foreground">
              {t(isSimple ? m.bestForHostBadge : m.bestForHostExpertBadge)}
            </span>
          ) : null}
        </div>
      ) : detail.bestForHost ? (
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          <span className="inline-flex items-center rounded-full border border-border bg-muted/50 px-2 py-0.5 text-[11px] font-medium leading-none text-foreground">
            {t(isSimple ? m.bestForHostBadge : m.bestForHostExpertBadge)}
          </span>
        </div>
      ) : null}

      {detail.hasCapabilityInfo ? (
        <div className="mt-2">
          {isSimple ? (
            detail.capabilities.length > 0 ? (
              <div className="flex flex-wrap items-center gap-1">
                {detail.capabilities.map((slot) => (
                  <span
                    className="inline-flex items-center rounded-md border border-border bg-muted/50 px-1.5 py-0.5 text-[11px] font-medium leading-none text-foreground"
                    key={slot}
                  >
                    {capabilityLabel(slot, t)}
                  </span>
                ))}
              </div>
            ) : null
          ) : (
            <CapabilityMatrix
              ariaLabel={t(m.capabilitiesAria)}
              capabilities={detail.capabilities}
              compact
              labels={capabilityLabels}
              vision={detail.vision}
            />
          )}
        </div>
      ) : null}

      {warningChips.length > 0 ? (
        <div className="mt-2 flex flex-wrap items-center gap-1">
          {warningChips.map((chip) => (
            <span
              className="inline-flex items-center rounded-md border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] px-1.5 py-0.5 text-[10px] font-medium leading-none text-app-warning"
              key={chip}
            >
              {chip}
            </span>
          ))}
        </div>
      ) : null}

      {!isSimple && expertRows.length > 0 ? (
        <dl
          className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1.5 border-t border-border pt-2"
          data-testid="model-detail-telemetry"
        >
          {expertRows.map((row) => (
            <div className="min-w-0" key={row.key}>
              <dt className="text-[10px] leading-tight text-muted-foreground">
                {row.label}
              </dt>
              <dd className="truncate text-[11px] font-medium leading-snug text-foreground tabular-nums">
                {row.value}
              </dd>
            </div>
          ))}
        </dl>
      ) : null}

      {detail.offline ? (
        <p className="mt-2 border-t border-border pt-1.5 text-[11px] leading-snug text-muted-foreground">
          {t(m.offlineHint)}
        </p>
      ) : null}
    </>
  );
}
