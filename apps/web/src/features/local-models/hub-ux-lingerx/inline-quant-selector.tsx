import { ArrowDown01Icon, Tick02Icon } from "@hugeicons/core-free-icons";
import {
  type KeyboardEvent,
  type MouseEvent,
  type RefObject,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

import { Icon } from "@/components/ui/icon";
import { useAnchoredSelectPopup } from "@/components/ui/select-popup";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { engineNameCopy } from "../local-model-engine";
import type { LocalModelsView } from "../local-models-queries";
import { formatGigabytes, type ModelEntry } from "../local-models-rules";
import { FluencyRatingBadge } from "./fluency-rating-badge";
import { localModelsHubUxMessages as m } from "./hub-ux.messages";
import {
  evaluateVariantFit,
  formatQuantDisplay,
  resolveVariantInstallBadge,
  type VariantFitLevel,
  type VariantInstallBadgeKind,
} from "./hub-ux-model";

const FIT_DOT_CLASSES: Record<VariantFitLevel, string> = {
  fits_now: "bg-app-success",
  tight: "bg-app-warning",
  exceeds: "bg-app-danger",
};

const FIT_TEXT_CLASSES: Record<VariantFitLevel, string> = {
  fits_now: "text-app-success",
  tight: "text-app-warning",
  exceeds: "text-app-danger",
};

const INSTALL_BADGE_CLASSES: Record<
  Exclude<VariantInstallBadgeKind, null>,
  string
> = {
  loaded:
    "border-[var(--app-status-success-border)] bg-[var(--app-status-success-surface)] text-app-success",
  loading: "border-app-info/30 bg-app-info/10 text-app-info",
  downloading: "border-app-info/30 bg-app-info/10 text-app-info",
  downloaded: "border-border/70 bg-muted/70 text-foreground/80",
  failed:
    "border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] text-app-danger",
};

function fitLevelLabel(
  level: VariantFitLevel,
  t: ReturnType<typeof useT>,
): string {
  switch (level) {
    case "fits_now":
      return t(m.quantFitFitsNow);
    case "tight":
      return t(m.quantFitTight);
    case "exceeds":
      return t(m.quantFitExceeds);
  }
}

function installBadgeLabel(
  kind: Exclude<VariantInstallBadgeKind, null>,
  t: ReturnType<typeof useT>,
): string {
  switch (kind) {
    case "loaded":
      return t(m.quantStatusLoaded);
    case "loading":
      return t(m.quantStatusLoading);
    case "downloading":
      return t(m.quantStatusDownloading);
    case "downloaded":
      return t(m.quantStatusDownloaded);
    case "failed":
      return t(m.quantStatusFailed);
  }
}

function normalizeTriggerSlug(groupKey: string): string {
  return groupKey.replace(/^(?:group:|featured:|source:|id:|active:)/u, "");
}

function InlineQuantPopover({
  id,
  modelDisplayName,
  onChoose,
  onClose,
  selectedId,
  simpleMode,
  triggerRef,
  variants,
  view,
}: {
  readonly id: string;
  readonly modelDisplayName: string;
  readonly onChoose: (modelId: string) => void;
  readonly onClose: (focusTrigger?: boolean) => void;
  readonly selectedId: string;
  readonly simpleMode: boolean;
  readonly triggerRef: RefObject<HTMLButtonElement | null>;
  readonly variants: readonly ModelEntry[];
  readonly view: LocalModelsView;
}) {
  const t = useT();
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const { popupRef, portalRoot, position, style, supportsPopover } =
    useAnchoredSelectPopup({
      align: "right",
      fixedWidth: true,
      layoutKey: variants.length,
      onClose,
      resolveWidth: ({ triggerWidth, viewportWidth }) =>
        Math.min(
          Math.max(triggerWidth, 320),
          Math.max(240, viewportWidth - 24),
        ),
      triggerRef,
    });

  // Pick at most one variant to carry the Recommended badge inside the menu,
  // preferring host/explicit recommendations that actually fit before falling
  // back to suitability_rank === 1.
  const recommendedVariantId = (() => {
    const fitting = variants.filter(
      (entry) => evaluateVariantFit(view, entry) === "fits_now",
    );
    const preferredPool = fitting.length > 0 ? fitting : variants;
    return (
      preferredPool.find((entry) => Boolean(entry.model.best_for_host))?.model
        .id ??
      preferredPool.find((entry) => entry.model.recommended)?.model.id ??
      preferredPool.find((entry) => entry.model.suitability_rank === 1)?.model
        .id
    );
  })();

  // Only surface engine labels in expert mode when sibling variants span >1 engine.
  const distinctEngines = new Set(
    variants
      .map((entry) => engineNameCopy(entry.model))
      .filter((name): name is string => Boolean(name)),
  );
  const showEngineDisambiguator = !simpleMode && distinctEngines.size > 1;

  useEffect(() => {
    optionRefs.current.length = variants.length;
    const selectedIdx = variants.findIndex(
      (entry) => entry.model.id === selectedId,
    );
    const initial = selectedIdx >= 0 ? selectedIdx : 0;
    optionRefs.current[initial]?.focus({ preventScroll: true });
  }, [selectedId, variants]);

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    event.stopPropagation();
    if (event.key === "Tab") {
      onClose(false);
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      onClose(true);
      return;
    }
    if (event.key === "Home") {
      event.preventDefault();
      optionRefs.current[0]?.focus();
      return;
    }
    if (event.key === "End") {
      event.preventDefault();
      optionRefs.current[variants.length - 1]?.focus();
      return;
    }
    const direction =
      event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    if (!direction) return;
    event.preventDefault();
    const current = optionRefs.current.findIndex(
      (node) => node === document.activeElement,
    );
    const next =
      current < 0
        ? 0
        : (current + direction + variants.length) % variants.length;
    optionRefs.current[next]?.focus();
  }

  return createPortal(
    <div
      aria-label={t(m.quantSelectorListboxAria, { name: modelDisplayName })}
      className="z-[110] m-0 overflow-hidden rounded-xl border border-border bg-popover text-popover-foreground shadow-lg outline-none"
      data-inline-quant-listbox=""
      data-side={position.side}
      id={id}
      onClick={(event) => event.stopPropagation()}
      onKeyDown={handleKeyDown}
      popover={supportsPopover ? "manual" : undefined}
      ref={popupRef}
      role="listbox"
      style={style}
      tabIndex={-1}
    >
      <div className="flex items-center justify-between border-b border-border/60 px-3 py-1.5 text-[11px] font-medium text-muted-foreground">
        <span>
          {t(simpleMode ? m.quantSelectorHeader : m.quantSelectorHeaderExpert)}
        </span>
      </div>
      <div className="max-h-72 space-y-0.5 overflow-y-auto p-1">
        {variants.map((variant, index) => {
          const vm = variant.model;
          const isSelected = vm.id === selectedId;
          const quantDisplay = formatQuantDisplay(vm, simpleMode, t);
          const fitLevel = evaluateVariantFit(view, variant);
          const installBadge = resolveVariantInstallBadge(variant);
          const isRecommended = vm.id === recommendedVariantId;
          const engineLabel = showEngineDisambiguator
            ? engineNameCopy(vm)
            : undefined;
          const sizeLabel = formatGigabytes(vm.download_bytes, t);

          return (
            <button
              aria-selected={isSelected}
              className={cn(
                "flex w-full flex-col gap-1 rounded-lg px-2.5 py-2 text-left transition-colors duration-100 focus-visible:bg-accent focus-visible:outline-none motion-reduce:transition-none",
                isSelected
                  ? "bg-accent/80 text-foreground"
                  : "hover:bg-accent/60 text-foreground",
                fitLevel === "exceeds" && "opacity-75",
              )}
              data-quant-fit={fitLevel}
              data-quant-option={vm.id}
              key={vm.id}
              onClick={(event) => {
                event.stopPropagation();
                onChoose(vm.id);
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  event.stopPropagation();
                  onChoose(vm.id);
                }
              }}
              ref={(node) => {
                optionRefs.current[index] = node;
              }}
              role="option"
              tabIndex={-1}
              type="button"
            >
              <span className="flex w-full items-center justify-between gap-2">
                <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                  <span className="truncate text-xs font-medium text-foreground">
                    {quantDisplay.primaryLabel}
                  </span>
                  {!simpleMode && quantDisplay.technicalTag ? (
                    <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] font-medium text-foreground/85">
                      {quantDisplay.technicalTag}
                    </span>
                  ) : null}
                  {engineLabel ? (
                    <span className="text-[10px] text-muted-foreground">
                      {engineLabel}
                    </span>
                  ) : null}
                  {isRecommended ? (
                    <span className="rounded-full bg-app-info/12 px-1.5 py-0.5 text-[10px] font-medium leading-none text-app-info">
                      {t(m.quantBadgeRecommended)}
                    </span>
                  ) : null}
                </span>
                <span className="flex shrink-0 items-center gap-1.5">
                  <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                    {sizeLabel}
                  </span>
                  <span
                    aria-hidden="true"
                    className="inline-flex size-3.5 items-center justify-center"
                  >
                    {isSelected ? (
                      <Icon
                        className="text-app-success"
                        icon={Tick02Icon}
                        size={13}
                      />
                    ) : null}
                  </span>
                </span>
              </span>

              <span className="flex w-full flex-wrap items-center gap-1.5 text-[10px]">
                <span
                  className={cn(
                    "inline-flex items-center gap-1 font-medium",
                    FIT_TEXT_CLASSES[fitLevel],
                  )}
                >
                  <span
                    aria-hidden="true"
                    className={cn(
                      "size-1.5 shrink-0 rounded-full",
                      FIT_DOT_CLASSES[fitLevel],
                    )}
                  />
                  {fitLevelLabel(fitLevel, t)}
                </span>
                {installBadge ? (
                  <span
                    className={cn(
                      "inline-flex items-center rounded-full border px-1.5 py-0.5 leading-none font-medium",
                      INSTALL_BADGE_CLASSES[installBadge],
                    )}
                    data-quant-install-badge={installBadge}
                  >
                    {installBadgeLabel(installBadge, t)}
                  </span>
                ) : null}
                <FluencyRatingBadge
                  compact
                  interactiveTooltip={false}
                  model={vm}
                  simpleMode={simpleMode}
                />
              </span>
            </button>
          );
        })}
      </div>
    </div>,
    portalRoot,
  );
}

export interface InlineQuantSelectorProps {
  readonly autoSwitchedForFit?: boolean;
  readonly disabled?: boolean;
  readonly groupKey?: string;
  readonly modelDisplayName: string;
  readonly onSelect: (modelId: string) => void;
  readonly selectedEntry: ModelEntry;
  readonly simpleMode?: boolean;
  readonly variants: readonly ModelEntry[];
  readonly view: LocalModelsView;
}

/**
 * Compact Raycast-style inline quantization dropdown for models with two or
 * more selectable variants. Single-variant models return `null` to stay clean.
 * Uses a portal popover (`useAnchoredSelectPopup`) so options are never clipped
 * by row `overflow-hidden` containers, and stops event propagation so clicking
 * never expands or collapses the parent row.
 */
export function InlineQuantSelector({
  autoSwitchedForFit = false,
  disabled = false,
  groupKey,
  modelDisplayName,
  onSelect,
  selectedEntry,
  simpleMode = false,
  variants,
  view,
}: InlineQuantSelectorProps) {
  const t = useT();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const restoreFocusOnCloseRef = useRef(false);
  const wasOpenRef = useRef(false);
  const listboxId = useId();
  const [open, setOpen] = useState(false);

  const isMultiVariant = variants.length >= 2;
  const isOpen = open && isMultiVariant && !disabled;

  useEffect(() => {
    if (isOpen) {
      wasOpenRef.current = true;
      restoreFocusOnCloseRef.current = false;
      return;
    }
    if (!wasOpenRef.current) return;
    wasOpenRef.current = false;
    const shouldRestoreFocus = restoreFocusOnCloseRef.current;
    restoreFocusOnCloseRef.current = false;
    if (!shouldRestoreFocus) return;
    const trigger = triggerRef.current;
    if (trigger && trigger.isConnected && !trigger.disabled) {
      trigger.focus();
    }
  }, [isOpen]);

  if (!isMultiVariant) {
    return null;
  }

  const quantDisplay = formatQuantDisplay(selectedEntry.model, simpleMode, t);
  const sizeLabel = formatGigabytes(selectedEntry.model.download_bytes, t);
  const fitLevel = evaluateVariantFit(view, selectedEntry);
  const triggerLabel = simpleMode
    ? quantDisplay.primaryLabel
    : (quantDisplay.technicalTag ?? quantDisplay.primaryLabel);
  const triggerText = t(m.quantTriggerCompact, {
    label: triggerLabel,
    size: sizeLabel,
  });
  const slug = normalizeTriggerSlug(
    groupKey ?? selectedEntry.model.group_id ?? selectedEntry.model.id,
  );

  function close(focusTrigger = false) {
    restoreFocusOnCloseRef.current = focusTrigger;
    setOpen(false);
  }

  function handleTriggerClick(event: MouseEvent<HTMLButtonElement>) {
    event.stopPropagation();
    if (disabled) return;
    restoreFocusOnCloseRef.current = false;
    setOpen((current) => !current);
  }

  function handleTriggerKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    if (
      !disabled &&
      (event.key === "ArrowDown" ||
        event.key === "ArrowUp" ||
        event.key === "Enter" ||
        event.key === " ")
    ) {
      event.preventDefault();
      event.stopPropagation();
      restoreFocusOnCloseRef.current = false;
      setOpen(true);
    }
  }

  return (
    <>
      <button
        aria-controls={isOpen ? listboxId : undefined}
        aria-expanded={isOpen}
        aria-haspopup="listbox"
        aria-label={t(m.quantSelectorAria, {
          current: triggerText,
          name: modelDisplayName,
        })}
        className={cn(
          "inline-flex h-7 max-w-[190px] shrink-0 items-center gap-1.5 rounded-lg border px-2 text-[11px] font-medium tabular-nums transition-[color,background-color,border-color] duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 motion-reduce:transition-none",
          autoSwitchedForFit
            ? "border-[var(--app-status-success-border)] bg-[var(--app-status-success-surface)] text-foreground hover:bg-[var(--app-status-success-surface)]/90"
            : "border-border/80 bg-muted/50 text-foreground/90 hover:border-border hover:bg-muted/85",
        )}
        data-auto-switched-fit={autoSwitchedForFit ? "true" : undefined}
        data-inline-quant-trigger={slug}
        data-selected-variant={selectedEntry.model.id}
        disabled={disabled}
        onClick={handleTriggerClick}
        onKeyDown={handleTriggerKeyDown}
        onPointerDown={(event) => event.stopPropagation()}
        ref={triggerRef}
        title={
          autoSwitchedForFit ? t(m.fitFilterAutoSwitchedHint) : triggerText
        }
        type="button"
      >
        <span
          aria-hidden="true"
          className={cn(
            "size-1.5 shrink-0 rounded-full",
            FIT_DOT_CLASSES[fitLevel],
          )}
        />
        <span
          className={cn(
            "min-w-0 truncate",
            !simpleMode && "font-mono text-[11px]",
          )}
        >
          {triggerText}
        </span>
        <Icon
          className={cn(
            "shrink-0 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none",
            isOpen && "rotate-180",
          )}
          icon={ArrowDown01Icon}
          size={12}
        />
      </button>
      {isOpen ? (
        <InlineQuantPopover
          id={listboxId}
          modelDisplayName={modelDisplayName}
          onChoose={(modelId) => {
            onSelect(modelId);
            close(true);
          }}
          onClose={close}
          selectedId={selectedEntry.model.id}
          simpleMode={simpleMode}
          triggerRef={triggerRef}
          variants={variants}
          view={view}
        />
      ) : null}
    </>
  );
}
