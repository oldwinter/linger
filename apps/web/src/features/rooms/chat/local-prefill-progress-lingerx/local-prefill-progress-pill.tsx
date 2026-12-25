import { BookOpen01Icon } from "@hugeicons/core-free-icons";
import { useEffect, useMemo, useState } from "react";

import { Icon } from "@/components/ui/icon";
import { useTranslation } from "@/i18n/use-translation";

import {
  detectSilentPrefillCandidate,
  LOCAL_PREFILL_SILENT_THRESHOLD_MS,
  LOCAL_PREFILL_TICK_MS,
  reconcileLocalPrefillTracking,
  resolveEffectiveSinceMs,
  resolveLocalPrefillProgressView,
  type LocalPrefillContextInput,
  type LocalPrefillProgressView,
  type LocalPrefillRunInput,
  type LocalPrefillTrackedEntry,
  type SilentPrefillCandidate,
} from "./local-prefill-progress-model";
import {
  formatLocalPrefillCharCount,
  formatLocalPrefillWaitDuration,
  localPrefillProgressMessages as m,
  resolveLocalPrefillAnnouncement,
} from "./local-prefill-progress.messages";

interface LocalPrefillTrackerState {
  readonly entries: Readonly<Record<string, LocalPrefillTrackedEntry>>;
  readonly scopeSignature: string;
  readonly tickNowMs: number;
}

/**
 * Tracks silent pre-first-token reading duration and monotonic progress across
 * active foreground dock runs. Starts a 1-second timer (plus a precise
 * threshold-crossing timeout so crossing 10,000 ms surfaces immediately at
 * 10,001 ms) only while an eligible local-model or real-prefill run is silently
 * reading, and clears all timers immediately upon first output token,
 * completion, cancellation, or unmount.
 */
export function useLocalPrefillProgress({
  clockNowOverride,
  localPrefillContext,
  runs,
  scopeSignature,
  shownRunKey,
}: {
  readonly clockNowOverride?: number;
  readonly localPrefillContext?: LocalPrefillContextInput;
  readonly runs: readonly LocalPrefillRunInput[];
  readonly scopeSignature: string;
  readonly shownRunKey?: string;
}): LocalPrefillProgressView | null {
  const candidates = useMemo(() => {
    const found: SilentPrefillCandidate[] = [];
    for (const run of runs) {
      const candidate = detectSilentPrefillCandidate(run, localPrefillContext);
      if (candidate) found.push(candidate);
    }
    return found;
  }, [localPrefillContext, runs]);

  const hasAnyCandidate = candidates.length > 0;
  const [tracker, setTracker] = useState<LocalPrefillTrackerState>(() => {
    const initialNow = clockNowOverride ?? Date.now();
    return {
      entries: reconcileLocalPrefillTracking(
        {},
        scopeSignature,
        scopeSignature,
        candidates,
        initialNow,
      ),
      scopeSignature,
      tickNowMs: initialNow,
    };
  });

  const liveNowMs = clockNowOverride ?? Date.now();
  const reconciledEntries = reconcileLocalPrefillTracking(
    tracker.entries,
    tracker.scopeSignature,
    scopeSignature,
    candidates,
    liveNowMs,
  );
  if (
    reconciledEntries !== tracker.entries ||
    tracker.scopeSignature !== scopeSignature
  ) {
    setTracker({
      entries: reconciledEntries,
      scopeSignature,
      tickNowMs: liveNowMs,
    });
  }

  const activeCandidate =
    (shownRunKey
      ? candidates.find((item) => item.runKey === shownRunKey)
      : undefined) ?? null;

  const tracked = activeCandidate
    ? reconciledEntries[activeCandidate.runKey]
    : undefined;
  const effectiveNowMs =
    clockNowOverride ??
    Math.max(tracker.tickNowMs, tracked?.observedSinceMs ?? tracker.tickNowMs);

  const view = activeCandidate
    ? resolveLocalPrefillProgressView({
        candidate: activeCandidate,
        hasExplicitClockOverride: clockNowOverride !== undefined,
        nowMs: effectiveNowMs,
        thresholdMs: localPrefillContext?.thresholdMs,
        tracked,
      })
    : null;

  const thresholdMs =
    typeof localPrefillContext?.thresholdMs === "number" &&
    Number.isFinite(localPrefillContext.thresholdMs) &&
    localPrefillContext.thresholdMs >= 0
      ? localPrefillContext.thresholdMs
      : LOCAL_PREFILL_SILENT_THRESHOLD_MS;

  const thresholdTargetMs =
    activeCandidate !== null && view === null && clockNowOverride === undefined
      ? resolveEffectiveSinceMs(
          activeCandidate,
          tracked,
          effectiveNowMs,
          false,
        ) +
        thresholdMs +
        1
      : null;

  useEffect(() => {
    if (!hasAnyCandidate || clockNowOverride !== undefined) return;
    const timer = window.setInterval(() => {
      setTracker((current) => ({
        ...current,
        tickNowMs: Date.now(),
      }));
    }, LOCAL_PREFILL_TICK_MS);
    return () => window.clearInterval(timer);
  }, [clockNowOverride, hasAnyCandidate]);

  useEffect(() => {
    if (thresholdTargetMs === null) return;
    const delayMs = Math.max(1, thresholdTargetMs - Date.now());
    const timeout = window.setTimeout(() => {
      setTracker((current) => ({
        ...current,
        tickNowMs: Date.now(),
      }));
    }, delayMs);
    return () => window.clearTimeout(timeout);
  }, [thresholdTargetMs]);

  return view;
}

/**
 * Raycast-minimal calm status strip displayed beneath the foreground status row
 * only when a local model silently reads a long input for more than 10 seconds.
 * - Branch A (`real_progress`): honest monotonic percentage, remaining character
 *   count, live wait timer, and slim 3px progress bar (`role="progressbar"`).
 * - Branch B (`honest_wait`): honest input character count and live wait timer
 *   reassurance with zero fake progress bar and zero pulsing animation dots.
 * - Screen-reader announcements are isolated in a throttled `sr-only` live
 *   region so ticking seconds never spam VoiceOver / NVDA every second.
 */
export function LocalPrefillProgressPill({
  view,
}: {
  readonly view: LocalPrefillProgressView;
}) {
  const { language, t } = useTranslation();
  const waitTime = formatLocalPrefillWaitDuration(view.waitSeconds, t);

  const label =
    view.kind === "real_progress"
      ? view.percent >= 100
        ? t(m.readingCompleteWaiting, { waitTime })
        : view.remainingChars !== undefined && view.remainingChars > 0
          ? t(m.readingWithRemaining, {
              percent: view.percent,
              remainingChars: formatLocalPrefillCharCount(
                view.remainingChars,
                language,
              ),
              waitTime,
            })
          : t(m.readingPercentOnly, {
              percent: view.percent,
              waitTime,
            })
      : view.inputChars !== undefined && view.inputChars > 0
        ? t(m.honestWaitWithInputChars, {
            inputChars: formatLocalPrefillCharCount(view.inputChars, language),
            waitTime,
          })
        : t(m.honestWaitGeneric, { waitTime });

  const announcement = resolveLocalPrefillAnnouncement(view, t, language);

  return (
    <div
      className="mt-1 flex max-w-full flex-col gap-1.5 rounded-lg border border-border/75 bg-app-surface-soft/55 px-2.5 py-1.5 text-[11.5px] leading-4 text-app-muted transition-opacity duration-200 motion-reduce:transition-none"
      data-branch={view.kind}
      data-testid="local-prefill-progress-pill"
    >
      <span
        aria-atomic="true"
        aria-live="polite"
        className="sr-only"
        data-testid="local-prefill-progress-live-region"
        role="status"
      >
        {announcement}
      </span>
      <div className="flex min-w-0 items-start gap-1.5">
        <Icon
          aria-hidden="true"
          className="mt-[1.5px] shrink-0 text-app-subtle"
          icon={BookOpen01Icon}
          size={13}
        />
        <span
          className="min-w-0 flex-1 break-words tabular-nums"
          data-testid="local-prefill-progress-label"
        >
          {label}
        </span>
      </div>
      {view.kind === "real_progress" ? (
        <div
          aria-label={t(m.progressBarAria)}
          aria-valuemax={100}
          aria-valuemin={0}
          aria-valuenow={view.percent}
          className="h-[3px] w-full overflow-hidden rounded-full bg-[var(--app-progress-track)]"
          data-testid="local-prefill-progress-bar"
          role="progressbar"
        >
          <div
            className="h-full w-full origin-left rounded-full bg-[var(--app-progress-fill)] transition-transform duration-300 ease-out motion-reduce:transition-none"
            style={{ transform: `scaleX(${view.percent / 100})` }}
          />
        </div>
      ) : null}
    </div>
  );
}
