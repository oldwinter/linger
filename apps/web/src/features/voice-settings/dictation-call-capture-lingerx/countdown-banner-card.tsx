import { Alert02Icon, Mic01Icon } from "@hugeicons/core-free-icons";
import { useEffect, useEffectEvent } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/cn";

import {
  MEETING_CALL_DETECTOR_COUNTDOWN_SECONDS,
  type MeetingCallCountdownPayload,
} from "./desktop-bridges";
import {
  dictationCallCaptureMessages as m,
  useDictationT,
} from "./dictation-call-capture-copy";
import { isImeCompositionEvent } from "./shortcut-format";

const EDITABLE_TARGET_SELECTOR = [
  "input",
  "textarea",
  "select",
  '[contenteditable=""]',
  '[contenteditable="true"]',
  '[contenteditable="plaintext-only"]',
  '[role="textbox"]',
  '[role="searchbox"]',
  '[role="combobox"]',
  '[role="spinbutton"]',
].join(", ");

const OPEN_OVERLAY_SELECTOR = [
  '[role="dialog"]:not([hidden])',
  '[role="alertdialog"]:not([hidden])',
  "dialog[open]",
  '[role="menu"]:not([hidden])',
  '[role="listbox"]:not([hidden])',
  "[data-select-portal]:not([hidden])",
  "[data-radix-popper-content-wrapper]:not([hidden])",
  '[data-slot="popover-content"][data-state="open"]',
  '[data-slot="dropdown-menu-content"][data-state="open"]',
  '[data-slot="select-content"][data-state="open"]',
].join(", ");

function isEditableEscapeTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (target instanceof HTMLElement && target.isContentEditable) return true;
  const editable = target.closest(EDITABLE_TARGET_SELECTOR);
  if (!editable) return false;
  return editable.getAttribute("contenteditable") !== "false";
}

function hasOpenOverlay(): boolean {
  if (typeof document === "undefined") return false;
  if (document.querySelector(OPEN_OVERLAY_SELECTOR)) {
    return true;
  }
  try {
    return Boolean(document.querySelector("[popover]:popover-open"));
  } catch {
    return false;
  }
}

function useCountdownEscape(starting: boolean, onSkipCall: () => void) {
  const handleEscapeKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (starting) return;
    if (
      event.defaultPrevented ||
      event.repeat ||
      isImeCompositionEvent(event)
    ) {
      return;
    }
    if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) {
      return;
    }
    if (event.key !== "Escape" && event.code !== "Escape") return;
    const activeElement =
      typeof document !== "undefined" ? document.activeElement : null;
    if (
      isEditableEscapeTarget(event.target) ||
      isEditableEscapeTarget(activeElement)
    ) {
      return;
    }
    if (hasOpenOverlay()) {
      return;
    }
    event.preventDefault();
    onSkipCall();
  });

  useEffect(() => {
    window.addEventListener("keydown", handleEscapeKeyDown);
    return () => window.removeEventListener("keydown", handleEscapeKeyDown);
  }, []);
}

function CountdownBannerActions({
  onSkipCall,
  onStartNow,
  starting,
}: {
  readonly onSkipCall: () => void;
  readonly onStartNow: () => void;
  readonly starting: boolean;
}) {
  const t = useDictationT();
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-2">
      <Button
        data-testid="meeting-call-countdown-start-now"
        disabled={starting}
        loading={starting}
        onClick={onStartNow}
        size="compact"
        tone="primary"
      >
        {t(m.countdownStartNow)}
      </Button>
      <Button
        aria-keyshortcuts="Escape"
        data-testid="meeting-call-countdown-skip"
        data-voice-risk="never"
        disabled={starting}
        onClick={onSkipCall}
        size="compact"
        tone="secondary"
      >
        {t(m.countdownSkipCall)}
      </Button>
    </div>
  );
}

function CountdownProgressBar({
  clampedSeconds,
  isCloud,
  progressRatio,
  totalSeconds,
}: {
  readonly clampedSeconds: number;
  readonly isCloud: boolean;
  readonly progressRatio: number;
  readonly totalSeconds: number;
}) {
  const t = useDictationT();
  return (
    <div
      aria-label={t(m.countdownProgressAria)}
      aria-valuemax={totalSeconds}
      aria-valuemin={0}
      aria-valuenow={clampedSeconds}
      className="h-[3px] w-full overflow-hidden bg-muted"
      role="progressbar"
    >
      <div
        className={cn(
          "h-full w-full origin-left transition-transform duration-300 motion-reduce:transition-none",
          isCloud ? "bg-app-warning" : "bg-primary",
        )}
        data-testid="meeting-call-countdown-progress"
        style={{ transform: `scaleX(${progressRatio})` }}
      />
    </div>
  );
}

export function CountdownBannerCard({
  actionError,
  starting,
  countdown,
  onSkipCall,
  onStartNow,
}: {
  readonly actionError: boolean;
  readonly starting: boolean;
  readonly countdown: MeetingCallCountdownPayload;
  readonly onSkipCall: () => void;
  readonly onStartNow: () => void;
}) {
  const t = useDictationT();
  useCountdownEscape(starting, onSkipCall);

  const totalSeconds =
    countdown.total_countdown_seconds ||
    MEETING_CALL_DETECTOR_COUNTDOWN_SECONDS;
  const clampedSeconds = Math.min(
    totalSeconds,
    Math.max(0, countdown.countdown_seconds),
  );
  const progressRatio = totalSeconds > 0 ? clampedSeconds / totalSeconds : 0;
  const isCloud = countdown.transcription_destination === "cloud";
  const providerDisplay =
    countdown.providerLabel.trim() || t(m.cloudProviderFallback);
  const detectedAppName =
    typeof countdown.detected_app?.name === "string" &&
    countdown.detected_app.name.trim()
      ? countdown.detected_app.name.trim()
      : t(m.unknownMeetingApp);

  return (
    <div className="mx-auto w-full max-w-3xl px-4 pt-4 md:px-6">
      <div
        aria-live={isCloud ? "assertive" : "polite"}
        className={cn(
          "overflow-hidden rounded-2xl border shadow-outline",
          isCloud
            ? "border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] text-foreground"
            : "border-border bg-card text-foreground",
        )}
        data-countdown-destination={countdown.transcription_destination}
        data-testid="meeting-call-countdown-banner"
        role={isCloud ? "alert" : "status"}
      >
        <div className="flex flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-start sm:justify-between">
          <div className="flex min-w-0 flex-1 items-start gap-2.5">
            <Icon
              className={cn(
                "mt-0.5 shrink-0",
                isCloud ? "text-app-warning" : "text-foreground/80",
              )}
              icon={isCloud ? Alert02Icon : Mic01Icon}
              size={18}
            />
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <p className="text-sm font-medium text-foreground">
                  {t(m.countdownTitle, { app: detectedAppName })}
                </p>
                {!isCloud ? (
                  <span className="inline-flex items-center rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground">
                    {t(m.countdownLocalBadge)}
                  </span>
                ) : null}
              </div>

              <p
                className="text-xs text-muted-foreground tabular-nums"
                data-testid="meeting-call-countdown-seconds"
              >
                {t(m.countdownSecondsHint, { seconds: clampedSeconds })}
              </p>

              {isCloud ? (
                <p
                  className="text-xs font-medium text-app-warning"
                  data-testid="meeting-call-countdown-cloud-warning"
                >
                  {t(m.countdownCloudAlert, { provider: providerDisplay })}
                </p>
              ) : null}

              {actionError ? (
                <p className="text-xs text-app-danger" role="alert">
                  {t(m.countdownActionFailed)}
                </p>
              ) : null}
            </div>
          </div>

          <CountdownBannerActions
            onSkipCall={onSkipCall}
            onStartNow={onStartNow}
            starting={starting}
          />
        </div>

        <CountdownProgressBar
          clampedSeconds={clampedSeconds}
          isCloud={isCloud}
          progressRatio={progressRatio}
          totalSeconds={totalSeconds}
        />
      </div>
    </div>
  );
}
