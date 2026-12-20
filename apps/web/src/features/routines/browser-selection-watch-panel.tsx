import {
  ArrowRight01Icon,
  Delete02Icon,
  PauseIcon,
  PlayIcon,
  RefreshIcon,
  Target02Icon,
} from "@hugeicons/core-free-icons";
import { useMemo, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import { StatusPill } from "@/components/ui/status-pill";
import type { RoutineDialogPrefill } from "@/features/rooms/task-sidebar/routine-dialog";
import { useT } from "@/i18n/use-translation";

import { routinesHubMessages as m } from "./routines-page.messages";

type WatchFrequency = 10 | 30 | 60;
type ComparisonRule = "text" | "number";
type WatchStatus = "enabled" | "paused";

const CONTROLLED_PAGE_URL = "https://status.example.test/overview";
const SELECTED_SELECTOR = "#service-status";
const UNRELATED_SELECTOR = "#release-note";
const SELECTED_BASELINE = "Operational";
const SELECTED_CURRENT = "Maintenance scheduled";

export interface BrowserSelectionWatchPanelProps {
  readonly onEnableScheduledAutomation: (prefill: RoutineDialogPrefill) => void;
}

function selectionWatchInstruction(
  selector: string,
  frequency: WatchFrequency,
  comparisonRule: ComparisonRule,
): string {
  const comparison =
    comparisonRule === "number" ? "numeric value" : "text content";
  return [
    `Recheck only ${selector} on ${CONTROLLED_PAGE_URL} using the authorized read-only browser.`,
    `Extract the selected region and compare its ${comparison} every ${frequency} minutes.`,
    "Ignore unrelated page changes. Report selector, login, and offline failures explicitly and keep the last verified snapshot.",
  ].join(" ");
}

export function BrowserSelectionWatchPanel({
  onEnableScheduledAutomation,
}: BrowserSelectionWatchPanelProps) {
  const t = useT();
  const [selector, setSelector] = useState(SELECTED_SELECTOR);
  const [frequency, setFrequency] = useState<WatchFrequency>(30);
  const [comparisonRule, setComparisonRule] = useState<ComparisonRule>("text");
  const [quietWhenUnchanged, setQuietWhenUnchanged] = useState(true);
  const [status, setStatus] = useState<WatchStatus>("enabled");
  const [deleted, setDeleted] = useState(false);
  const [selecting, setSelecting] = useState(false);
  const [previewed, setPreviewed] = useState(false);

  const selectorState = useMemo(() => {
    const normalized = selector.trim();
    if (!normalized) return "empty" as const;
    if (normalized === SELECTED_SELECTOR) return "selected" as const;
    if (normalized === UNRELATED_SELECTOR) return "unrelated" as const;
    return "missing" as const;
  }, [selector]);

  const extractionValue =
    selectorState === "selected"
      ? SELECTED_CURRENT
      : selectorState === "unrelated"
        ? "Release 2026.12"
        : "";

  const enableScheduledAutomation = () => {
    onEnableScheduledAutomation({
      cadenceKind: "every_n_minutes",
      instruction: selectionWatchInstruction(
        selector.trim() || SELECTED_SELECTOR,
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
        aria-labelledby="selection-watch-title"
        className="rounded-xl border border-border bg-card p-4 shadow-town-sm"
        data-testid="selection-watch-panel"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2
              className="text-sm font-medium text-foreground"
              id="selection-watch-title"
            >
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
              setSelector(SELECTED_SELECTOR);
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

  return (
    <section
      aria-labelledby="selection-watch-title"
      className="rounded-xl border border-border bg-card p-4 shadow-town-sm"
      data-testid="selection-watch-panel"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h2
              className="text-sm font-medium text-foreground"
              id="selection-watch-title"
            >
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
              <span className="truncate">{CONTROLLED_PAGE_URL}</span>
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
              <button
                className={`w-full rounded-md border px-3 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                  selectorState === "selected"
                    ? "border-primary bg-primary/5 text-foreground"
                    : "border-border bg-card text-muted-foreground hover:border-primary/50"
                }`}
                data-testid="selection-watch-target"
                onClick={() => {
                  setSelector(SELECTED_SELECTOR);
                  setSelecting(false);
                  setPreviewed(false);
                }}
                type="button"
              >
                <span className="flex items-center justify-between gap-2">
                  <span>
                    <span className="block font-medium text-foreground">
                      Service status
                    </span>
                    <span className="mt-1 block text-muted-foreground">
                      {SELECTED_CURRENT}
                    </span>
                  </span>
                  {selectorState === "selected" ? (
                    <StatusPill tone="success">
                      {t(m.selectionWatchSelectedBadge)}
                    </StatusPill>
                  ) : null}
                </span>
              </button>
              <div
                className="rounded-md border border-dashed border-border px-3 py-2 text-muted-foreground"
                data-testid="selection-watch-unrelated"
              >
                <span className="block font-medium text-foreground">
                  Release note
                </span>
                <span className="mt-1 block">Release 2026.12</span>
                <span className="mt-1 block text-2xs">
                  {t(m.selectionWatchUnrelatedChange)}
                </span>
              </div>
            </div>
          </div>
          <div className="mt-3 flex flex-wrap gap-2">
            <Button
              onClick={() => {
                setSelecting((current) => !current);
                setPreviewed(false);
              }}
              size="compact"
              tone={selecting ? "primary" : "secondary"}
              type="button"
            >
              <Icon icon={Target02Icon} size={13} />
              {t(m.selectionWatchRelocate)}
            </Button>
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
            <p className="mt-2 text-2xs text-app-muted" role="status">
              {t(m.selectionWatchRelocateHint)}
            </p>
          ) : null}
        </div>

        <div className="min-w-0 space-y-3">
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
            onClick={() => setDeleted(true)}
            size="compact"
            tone="ghost"
            type="button"
          >
            <Icon icon={Delete02Icon} size={13} />
            {t(m.selectionWatchDelete)}
          </Button>
        </div>
        <Button
          disabled={!canPreview || isPaused}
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
