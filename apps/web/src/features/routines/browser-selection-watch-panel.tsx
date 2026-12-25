import {
  ArrowRight01Icon,
  Delete02Icon,
  PauseIcon,
  PlayIcon,
  RefreshIcon,
  Target02Icon,
} from "@hugeicons/core-free-icons";
import { useEffect, useId, useMemo, useRef, useState } from "react";

import { Button, buttonClassName } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import { StatusPill } from "@/components/ui/status-pill";
import type { RoutineDialogPrefill } from "@/features/rooms/task-sidebar/routine-dialog";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { isImeComposition } from "@/lib/ime";

import {
  DEFAULT_SELECTION_WATCH_PREVIEW_REGIONS,
  formatSelectionWatchRelocateHint,
  normalizeSelectionWatchSelector,
  resolveSelectionWatchPageUrl,
  resolveSelectionWatchPreviewRegions,
  resolveSelectionWatchRelocateGuidance,
  SELECTED_SELECTOR,
  type SelectionWatchPreviewRegion,
} from "./browser-selection-watch-model";
import { selectionWatchLingerxMessages as swm } from "./browser-selection-watch.messages";
import { routinesHubMessages as m } from "./routines-page.messages";

type WatchFrequency = 10 | 30 | 60;
type ComparisonRule = "text" | "number";
type WatchStatus = "enabled" | "paused";

const SELECTED_BASELINE = "Operational";

// Tracks which mounted relocating panel most recently received user interaction
// so pressing Escape after clicking a static non-focusable element inside a
// panel cancels only that panel without interfering with sibling panels or
// outside dialogs.
let lastRelocateOwnerPanel: HTMLElement | null = null;

function isDocumentBodyFallback(node: EventTarget | null): boolean {
  return (
    node === null ||
    node === document ||
    node === document.body ||
    node === document.documentElement
  );
}

export interface BrowserSelectionWatchPanelProps {
  readonly initialPageUrl?: string;
  readonly onEnableScheduledAutomation: (prefill: RoutineDialogPrefill) => void;
  readonly previewRegions?: readonly SelectionWatchPreviewRegion[];
}

function selectionWatchInstruction(
  pageUrl: string,
  selector: string,
  frequency: WatchFrequency,
  comparisonRule: ComparisonRule,
): string {
  const comparison =
    comparisonRule === "number" ? "numeric value" : "text content";
  return [
    `Recheck only ${selector} on ${pageUrl} using the authorized read-only browser.`,
    `Extract the selected region and compare its ${comparison} every ${frequency} minutes.`,
    "Ignore unrelated page changes. Report selector, login, and offline failures explicitly and keep the last verified snapshot.",
  ].join(" ");
}

export function BrowserSelectionWatchPanel({
  initialPageUrl = "",
  onEnableScheduledAutomation,
  previewRegions = DEFAULT_SELECTION_WATCH_PREVIEW_REGIONS,
}: BrowserSelectionWatchPanelProps) {
  const t = useT();
  const instanceId = useId();
  const titleId = `${instanceId}-title`;
  const relocateButtonId = `${instanceId}-relocate-button`;
  const relocateHintId = `${instanceId}-relocate-hint`;
  const urlFeedbackId = `${instanceId}-url-feedback`;
  const panelRef = useRef<HTMLElement>(null);
  const relocateButtonRef = useRef<HTMLButtonElement>(null);
  const panelOwnsBodyEscapeRef = useRef(false);
  const displayRegions = useMemo(
    () => resolveSelectionWatchPreviewRegions(previewRegions),
    [previewRegions],
  );
  const defaultSelector = useMemo(
    () =>
      displayRegions.find((region) => region.selectable)?.selector ??
      SELECTED_SELECTOR,
    [displayRegions],
  );
  const [pageUrl, setPageUrl] = useState(initialPageUrl);
  const [selector, setSelector] = useState(defaultSelector);
  const [frequency, setFrequency] = useState<WatchFrequency>(30);
  const [comparisonRule, setComparisonRule] = useState<ComparisonRule>("text");
  const [quietWhenUnchanged, setQuietWhenUnchanged] = useState(true);
  const [status, setStatus] = useState<WatchStatus>("enabled");
  const [deleted, setDeleted] = useState(false);
  const [selecting, setSelecting] = useState(false);
  const [previewed, setPreviewed] = useState(false);

  useEffect(() => {
    if (!selecting) {
      panelOwnsBodyEscapeRef.current = false;
      if (lastRelocateOwnerPanel === panelRef.current) {
        lastRelocateOwnerPanel = null;
      }
      return;
    }
    const panel = panelRef.current;
    if (!panel) return;

    panelOwnsBodyEscapeRef.current = true;
    lastRelocateOwnerPanel = panel;

    const handleInteraction = (event: Event) => {
      const target = event.target;
      if (target instanceof Node && panel.contains(target)) {
        panelOwnsBodyEscapeRef.current = true;
        lastRelocateOwnerPanel = panel;
      } else {
        panelOwnsBodyEscapeRef.current = false;
        if (lastRelocateOwnerPanel === panel) {
          lastRelocateOwnerPanel = null;
        }
      }
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || isImeComposition(event)) return;
      const target = event.target;
      const activeElement = document.activeElement;
      const eventInPanel = target instanceof Node && panel.contains(target);
      const focusInPanel =
        activeElement instanceof Node && panel.contains(activeElement);
      const bodyFallback =
        isDocumentBodyFallback(target) && isDocumentBodyFallback(activeElement);
      const ownedByThisPanel =
        eventInPanel ||
        focusInPanel ||
        (bodyFallback &&
          panelOwnsBodyEscapeRef.current &&
          lastRelocateOwnerPanel === panel);
      if (!ownedByThisPanel) return;

      event.preventDefault();
      event.stopPropagation();
      setSelecting(false);
      relocateButtonRef.current?.focus();
    };

    document.addEventListener("pointerdown", handleInteraction, true);
    document.addEventListener("mousedown", handleInteraction, true);
    document.addEventListener("click", handleInteraction, true);
    document.addEventListener("focusin", handleInteraction, true);
    document.addEventListener("keydown", handleKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", handleInteraction, true);
      document.removeEventListener("mousedown", handleInteraction, true);
      document.removeEventListener("click", handleInteraction, true);
      document.removeEventListener("focusin", handleInteraction, true);
      document.removeEventListener("keydown", handleKeyDown, true);
      panelOwnsBodyEscapeRef.current = false;
      if (lastRelocateOwnerPanel === panel) {
        lastRelocateOwnerPanel = null;
      }
    };
  }, [selecting]);

  const normalizedSelector = normalizeSelectionWatchSelector(selector);

  const matchedSelectableRegion = useMemo(
    () =>
      displayRegions.find(
        (region) => region.selectable && region.selector === normalizedSelector,
      ),
    [displayRegions, normalizedSelector],
  );
  const matchedIgnoredRegion = useMemo(
    () =>
      displayRegions.find(
        (region) =>
          !region.selectable &&
          normalizeSelectionWatchSelector(region.selector) ===
            normalizedSelector,
      ),
    [displayRegions, normalizedSelector],
  );

  const selectorState = useMemo(() => {
    if (!normalizedSelector) return "empty" as const;
    if (matchedSelectableRegion) return "selected" as const;
    if (matchedIgnoredRegion) return "unrelated" as const;
    return "missing" as const;
  }, [matchedIgnoredRegion, matchedSelectableRegion, normalizedSelector]);

  const relocateGuidance = useMemo(
    () => resolveSelectionWatchRelocateGuidance(displayRegions, selector),
    [displayRegions, selector],
  );
  const relocateHint = formatSelectionWatchRelocateHint(relocateGuidance, t);

  const extractionValue =
    matchedSelectableRegion?.currentValue ??
    matchedIgnoredRegion?.currentValue ??
    "";

  const pageUrlState = useMemo(
    () => resolveSelectionWatchPageUrl(pageUrl),
    [pageUrl],
  );

  const enableScheduledAutomation = () => {
    if (pageUrlState.kind !== "valid") return;
    onEnableScheduledAutomation({
      cadenceKind: "every_n_minutes",
      instruction: selectionWatchInstruction(
        pageUrlState.url,
        normalizedSelector || defaultSelector,
        frequency,
        comparisonRule,
      ),
      intervalMinutes: frequency,
      mode: "recurring",
      name: t(m.selectionWatchAutomationName),
      quietWhenUnchanged,
    });
  };

  if (deleted) {
    return (
      <section
        aria-labelledby={titleId}
        className="rounded-xl border border-border bg-card p-4 shadow-town-sm"
        data-testid="selection-watch-panel"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-medium text-foreground" id={titleId}>
              {t(m.selectionWatchTitle)}
            </h2>
            <p className="mt-1 text-xs text-muted-foreground">
              {t(m.selectionWatchDeleted)}
            </p>
          </div>
          <Button
            onClick={() => {
              setDeleted(false);
              setStatus("enabled");
              setPageUrl(initialPageUrl);
              setSelector(defaultSelector);
              setSelecting(false);
              setPreviewed(false);
            }}
            size="compact"
            tone="secondary"
            type="button"
          >
            {t(m.selectionWatchRestoreDraft)}
          </Button>
        </div>
      </section>
    );
  }

  const isPaused = status === "paused";
  const canPreview = selectorState === "selected";
  const canEnable = canPreview && !isPaused && pageUrlState.kind === "valid";
  const hasPageUrlError =
    pageUrlState.kind === "invalid" ||
    pageUrlState.kind === "reserved_test_host";

  return (
    <section
      aria-labelledby={titleId}
      className="rounded-xl border border-border bg-card p-4 shadow-town-sm"
      data-testid="selection-watch-panel"
      ref={panelRef}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-sm font-medium text-foreground" id={titleId}>
              {t(m.selectionWatchTitle)}
            </h2>
            <StatusPill tone={isPaused ? "warning" : "success"}>
              {t(isPaused ? m.selectionWatchPaused : m.selectionWatchEnabled)}
            </StatusPill>
          </div>
          <p className="mt-1 max-w-2xl text-xs leading-5 text-muted-foreground">
            {t(m.selectionWatchSubtitle)}
          </p>
        </div>
        <span className="inline-flex items-center gap-1.5 rounded-full border border-border bg-app-surface-soft px-2.5 py-1 text-2xs font-medium text-muted-foreground">
          <span
            aria-hidden="true"
            className="size-1.5 rounded-full bg-sky-500"
          />
          {t(m.selectionWatchControlledBrowser)}
        </span>
      </div>

      <div className="mt-4 grid gap-4 lg:grid-cols-[1.2fr_0.8fr]">
        <div className="min-w-0 rounded-lg border border-border bg-app-surface-soft p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2 text-xs font-medium text-foreground">
              <Icon icon={Target02Icon} size={14} />
              <span
                className={cn(
                  "truncate",
                  pageUrlState.kind !== "valid" && "text-muted-foreground",
                )}
                data-testid="selection-watch-preview-url"
                title={
                  pageUrlState.kind === "valid" ? pageUrlState.url : undefined
                }
              >
                {pageUrlState.kind === "valid"
                  ? pageUrlState.url
                  : t(swm.targetUrlUnsetPreviewLabel)}
              </span>
            </div>
            <span className="text-2xs text-muted-foreground">
              {t(m.selectionWatchSyntheticFixture)}
            </span>
          </div>

          <div className="mt-3 overflow-hidden rounded-lg border border-border bg-background">
            <div className="border-b border-border/70 px-3 py-2 text-2xs text-muted-foreground">
              {t(m.selectionWatchPreviewHeading)}
            </div>
            <div className="space-y-2 p-3 text-xs">
              {displayRegions.map((region) => {
                if (!region.selectable) {
                  return (
                    <div
                      className="rounded-md border border-dashed border-border px-3 py-2 text-muted-foreground"
                      data-testid="selection-watch-unrelated"
                      key={region.id}
                    >
                      <span className="block font-medium text-foreground">
                        {region.label}
                      </span>
                      <span className="mt-1 block">{region.currentValue}</span>
                      <span className="mt-1 block text-2xs">
                        {t(m.selectionWatchUnrelatedChange)}
                      </span>
                    </div>
                  );
                }

                const isSelected = normalizedSelector === region.selector;
                const targetAriaLabel = selecting
                  ? isSelected
                    ? t(swm.targetConfirmAria, {
                        region: region.label,
                        value: region.currentValue,
                      })
                    : t(swm.targetRestoreAria, {
                        region: region.label,
                        value: region.currentValue,
                      })
                  : isSelected
                    ? t(swm.targetSelectedAria, {
                        region: region.label,
                        value: region.currentValue,
                      })
                    : t(swm.targetUnselectedAria, {
                        region: region.label,
                        value: region.currentValue,
                      });

                return (
                  <button
                    aria-describedby={selecting ? relocateHintId : undefined}
                    aria-label={targetAriaLabel}
                    aria-pressed={isSelected}
                    className={cn(
                      "w-full rounded-md border px-3 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
                      isSelected && selecting
                        ? "border-primary bg-primary/10 text-foreground ring-2 ring-primary/25"
                        : isSelected
                          ? "border-primary bg-primary/5 text-foreground"
                          : selecting
                            ? "border-primary/80 bg-primary/5 text-foreground ring-2 ring-primary/25 hover:bg-primary/10"
                            : "border-border bg-card text-muted-foreground hover:border-primary/50",
                    )}
                    data-relocating={selecting ? "true" : "false"}
                    data-testid="selection-watch-target"
                    key={region.id}
                    onClick={() => {
                      setSelector(region.selector);
                      setSelecting(false);
                      setPreviewed(false);
                    }}
                    type="button"
                  >
                    <span className="flex items-center justify-between gap-2">
                      <span>
                        <span className="block font-medium text-foreground">
                          {region.label}
                        </span>
                        <span className="mt-1 block text-muted-foreground">
                          {region.currentValue}
                        </span>
                      </span>
                      {isSelected ? (
                        <StatusPill tone="success">
                          {t(m.selectionWatchSelectedBadge)}
                        </StatusPill>
                      ) : selecting ? (
                        <StatusPill tone="info">
                          {t(
                            relocateGuidance.kind === "single-restore"
                              ? swm.targetRestoreBadge
                              : swm.targetSelectableBadge,
                          )}
                        </StatusPill>
                      ) : null}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
          <div className="mt-3 flex flex-wrap gap-2">
            <button
              aria-describedby={selecting ? relocateHintId : undefined}
              aria-pressed={selecting}
              className={buttonClassName({
                size: "compact",
                tone: selecting ? "primary" : "secondary",
              })}
              data-testid="selection-watch-relocate"
              id={relocateButtonId}
              onClick={() => {
                setSelecting((current) => !current);
                setPreviewed(false);
              }}
              ref={relocateButtonRef}
              type="button"
            >
              <Icon icon={Target02Icon} size={13} />
              {t(m.selectionWatchRelocate)}
            </button>
            <Button
              disabled={!canPreview || isPaused}
              onClick={() => setPreviewed(true)}
              size="compact"
              tone="secondary"
              type="button"
            >
              <Icon icon={RefreshIcon} size={13} />
              {t(m.selectionWatchPreviewExtraction)}
            </Button>
          </div>
          {selecting ? (
            <p
              aria-atomic="true"
              aria-live="polite"
              className="mt-2 text-2xs leading-4 text-app-muted"
              data-testid="selection-watch-relocate-hint"
              id={relocateHintId}
              role="status"
            >
              {relocateHint}
            </p>
          ) : null}
        </div>

        <div className="min-w-0 space-y-3">
          <label className="block text-xs font-medium text-foreground">
            {t(swm.targetUrlLabel)}
            <input
              aria-describedby={urlFeedbackId}
              aria-invalid={hasPageUrlError || undefined}
              aria-label={t(swm.targetUrlLabel)}
              className="mt-1.5 h-9 w-full rounded-lg border border-border bg-background px-2.5 font-mono text-xs text-foreground outline-none focus:border-app-field-focus focus:ring-2 focus:ring-ring"
              data-testid="selection-watch-url"
              onChange={(event) => setPageUrl(event.target.value)}
              placeholder={t(swm.targetUrlPlaceholder)}
              type="url"
              value={pageUrl}
            />
          </label>
          {pageUrlState.kind === "reserved_test_host" ? (
            <p
              className="text-2xs text-app-danger"
              id={urlFeedbackId}
              role="alert"
            >
              {t(swm.targetUrlReservedError)}
            </p>
          ) : pageUrlState.kind === "invalid" ? (
            <p
              className="text-2xs text-app-danger"
              id={urlFeedbackId}
              role="alert"
            >
              {t(swm.targetUrlError)}
            </p>
          ) : (
            <p className="text-2xs text-muted-foreground" id={urlFeedbackId}>
              {t(swm.targetUrlHelp)}
            </p>
          )}

          <label className="block text-xs font-medium text-foreground">
            {t(m.selectionWatchSelectorLabel)}
            <input
              aria-label={t(m.selectionWatchSelectorLabel)}
              className="mt-1.5 h-9 w-full rounded-lg border border-border bg-background px-2.5 font-mono text-xs text-foreground outline-none focus:border-app-field-focus focus:ring-2 focus:ring-ring"
              data-testid="selection-watch-selector"
              onChange={(event) => {
                setSelector(event.target.value);
                setPreviewed(false);
              }}
              placeholder={t(m.selectionWatchSelectorPlaceholder)}
              value={selector}
            />
          </label>
          {selectorState === "missing" || selectorState === "empty" ? (
            <p className="text-2xs text-app-danger" role="alert">
              {t(m.selectionWatchSelectorError)}
            </p>
          ) : (
            <p className="text-2xs text-muted-foreground">
              {t(m.selectionWatchSelectorHelp)}
            </p>
          )}

          <label className="block text-xs font-medium text-foreground">
            {t(m.selectionWatchComparisonLabel)}
            <Select
              aria-label={t(m.selectionWatchComparisonLabel)}
              className="mt-1.5 h-9 w-full rounded-lg border border-border bg-background px-2.5 text-xs text-foreground outline-none focus:border-app-field-focus focus:ring-2 focus:ring-ring"
              onValueChange={(value) =>
                setComparisonRule(value as ComparisonRule)
              }
              value={comparisonRule}
            >
              <SelectItem value="text">
                {t(m.selectionWatchCompareText)}
              </SelectItem>
              <SelectItem value="number">
                {t(m.selectionWatchCompareNumber)}
              </SelectItem>
            </Select>
          </label>

          <label className="block text-xs font-medium text-foreground">
            {t(m.selectionWatchFrequencyLabel)}
            <Select
              aria-label={t(m.selectionWatchFrequencyLabel)}
              className="mt-1.5 h-9 w-full rounded-lg border border-border bg-background px-2.5 text-xs text-foreground outline-none focus:border-app-field-focus focus:ring-2 focus:ring-ring"
              onValueChange={(value) =>
                setFrequency(Number(value) as WatchFrequency)
              }
              value={String(frequency)}
            >
              <SelectItem value="10">
                {t(m.selectionWatchFrequency10)}
              </SelectItem>
              <SelectItem value="30">
                {t(m.selectionWatchFrequency30)}
              </SelectItem>
              <SelectItem value="60">
                {t(m.selectionWatchFrequency60)}
              </SelectItem>
            </Select>
          </label>

          <label className="flex items-start gap-2 rounded-lg border border-border bg-app-surface-soft px-3 py-2 text-xs text-foreground">
            <input
              checked={quietWhenUnchanged}
              className="mt-0.5 size-3.5 accent-primary"
              onChange={(event) => setQuietWhenUnchanged(event.target.checked)}
              type="checkbox"
            />
            <span>
              {t(m.selectionWatchSilenceLabel)}
              <span className="mt-0.5 block text-2xs leading-4 text-muted-foreground">
                {t(m.selectionWatchSilenceHint)}
              </span>
            </span>
          </label>
        </div>
      </div>

      {previewed && canPreview ? (
        <div
          className="mt-4 rounded-lg border border-(--app-status-success-border)/50 bg-app-status-success-surface px-3 py-2.5"
          data-testid="selection-watch-result"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs font-medium text-foreground">
              {t(m.selectionWatchResultTitle)}
            </p>
            <StatusPill tone="success">
              {t(m.selectionWatchDiffBadge)}
            </StatusPill>
          </div>
          <div className="mt-2 grid gap-2 text-xs sm:grid-cols-2">
            <div className="rounded-md border border-border/70 bg-card px-2.5 py-2">
              <span className="block text-2xs text-muted-foreground">
                {t(m.selectionWatchBaselineLabel)}
              </span>
              <span className="mt-1 block font-medium text-foreground">
                {SELECTED_BASELINE}
              </span>
            </div>
            <div className="rounded-md border border-border/70 bg-card px-2.5 py-2">
              <span className="block text-2xs text-muted-foreground">
                {t(m.selectionWatchCurrentLabel)}
              </span>
              <span className="mt-1 block font-medium text-foreground">
                {extractionValue}
              </span>
            </div>
          </div>
          <p className="mt-2 flex items-center gap-1.5 text-2xs text-muted-foreground">
            <Icon icon={ArrowRight01Icon} size={12} />
            {t(m.selectionWatchIgnoreUnrelated)}
          </p>
        </div>
      ) : null}

      <div className="mt-4 rounded-lg border border-(--app-status-warning-border)/60 bg-(--app-status-warning-surface) px-3 py-2.5">
        <p className="text-xs font-medium text-foreground">
          {t(m.selectionWatchBoundaryTitle)}
        </p>
        <p className="mt-1 text-2xs leading-4 text-muted-foreground">
          {t(m.selectionWatchBoundaryBody)}
        </p>
      </div>

      <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-border/70 pt-3">
        <div className="flex flex-wrap gap-2">
          <Button
            aria-label={t(
              isPaused ? m.selectionWatchResume : m.selectionWatchPause,
            )}
            onClick={() => setStatus(isPaused ? "enabled" : "paused")}
            size="compact"
            tone="ghost"
            type="button"
          >
            <Icon icon={isPaused ? PlayIcon : PauseIcon} size={13} />
            {t(isPaused ? m.selectionWatchResume : m.selectionWatchPause)}
          </Button>
          <Button
            data-voice-risk="never"
            onClick={() => {
              setSelecting(false);
              setDeleted(true);
            }}
            size="compact"
            tone="ghost"
            type="button"
          >
            <Icon icon={Delete02Icon} size={13} />
            {t(m.selectionWatchDelete)}
          </Button>
        </div>
        <Button
          disabled={!canEnable}
          onClick={enableScheduledAutomation}
          size="compact"
          tone="primary"
          type="button"
        >
          {t(m.selectionWatchEnable)}
        </Button>
      </div>
    </section>
  );
}
