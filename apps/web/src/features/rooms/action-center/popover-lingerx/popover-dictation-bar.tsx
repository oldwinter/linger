import {
  Cancel01Icon,
  Mic01Icon,
  RefreshIcon,
  StopIcon,
} from "@hugeicons/core-free-icons";

import { Icon } from "@/components/ui/icon";
import { useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { activityPopoverMessages as pm } from "./activity-popover.messages";
import type { PopoverDictationState } from "./use-popover-dictation";

const LEVEL_WEIGHTS = [0.65, 1, 0.78] as const;

export interface PopoverDictationStatusStripProps {
  readonly dictation: PopoverDictationState;
}

/**
 * Compact inline status strip rendered above the popover input while voice
 * dictation is connecting, recording, or transcribing, plus a clean inline
 * error bar when dictation cannot start or complete.
 */
export function PopoverDictationStatusStrip({
  dictation,
}: PopoverDictationStatusStripProps) {
  const { t } = useTranslation();

  if (dictation.active) {
    const isRecording = dictation.status === "recording";
    const isTranscribing = dictation.status === "transcribing";
    const statusLabel = isRecording
      ? t(pm.dictationRecording)
      : isTranscribing
        ? t(pm.dictationTranscribing)
        : t(pm.dictationConnecting);
    const amplitude = isRecording
      ? Math.sqrt(Math.min(1, Math.max(0, dictation.level)))
      : 0;

    return (
      <div
        className="mb-2 flex items-center justify-between gap-2 rounded-lg border border-border/80 bg-app-surface-soft px-2.5 py-1.5 text-xs"
        data-dictation-status={dictation.status}
        data-testid="activity-popover-dictation-bar"
        role="status"
      >
        <div className="flex min-w-0 flex-1 items-center gap-2">
          {isRecording ? (
            <span
              aria-hidden="true"
              className="flex shrink-0 items-center gap-1.5"
            >
              <span className="size-2 rounded-full bg-app-danger motion-safe:animate-pulse" />
              <span className="inline-flex h-3 items-end gap-0.5">
                {LEVEL_WEIGHTS.map((weight) => {
                  const scaleY = Math.max(
                    0.25,
                    Math.min(1, (0.32 + amplitude * 0.68) * weight),
                  );
                  return (
                    <span
                      className="h-3 w-0.5 origin-bottom rounded-full bg-foreground/70 transition-transform duration-75 motion-reduce:transition-none"
                      key={weight}
                      style={{ transform: `scaleY(${scaleY.toFixed(2)})` }}
                    />
                  );
                })}
              </span>
            </span>
          ) : (
            <Icon
              className="shrink-0 text-muted-foreground motion-safe:animate-spin"
              icon={RefreshIcon}
              size={13}
            />
          )}

          <span className="shrink-0 font-medium text-foreground">
            {statusLabel}
          </span>

          {dictation.liveText.trim() ? (
            <span
              className="min-w-0 flex-1 truncate text-muted-foreground"
              data-testid="activity-popover-dictation-live-text"
            >
              {dictation.liveText.trim()}
            </span>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <button
            aria-label={t(pm.dictationCancel)}
            className="inline-flex h-6 items-center gap-1 rounded-md border border-border bg-card px-2 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            data-testid="activity-popover-dictation-cancel"
            onClick={dictation.cancel}
            title={t(pm.dictationCancel)}
            type="button"
          >
            <Icon icon={Cancel01Icon} size={11} />
            <span className="hidden sm:inline">{t(pm.cancelRun)}</span>
          </button>

          <button
            aria-label={t(pm.dictationStop)}
            className="inline-flex h-6 items-center gap-1 rounded-md bg-foreground px-2 text-[11px] font-medium text-background transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-45"
            data-testid="activity-popover-dictation-stop"
            disabled={isTranscribing || dictation.status === "connecting"}
            onClick={() => void dictation.stop()}
            title={t(pm.dictationStop)}
            type="button"
          >
            <Icon icon={StopIcon} size={10} />
            <span>{t(pm.dictationStopShort)}</span>
          </button>
        </div>
      </div>
    );
  }

  if (dictation.errorMessage) {
    return (
      <div
        className="mb-2 flex items-center justify-between gap-2 rounded-lg border border-(--app-status-danger-border) bg-(--app-status-danger-surface) px-2.5 py-1.5 text-xs text-(--app-status-danger-text)"
        data-testid="activity-popover-dictation-error"
        role="alert"
      >
        <span className="min-w-0 flex-1 leading-4">
          {dictation.errorMessage}
        </span>
        <button
          aria-label={t(pm.dictationClearNotice)}
          className="inline-flex size-5 shrink-0 items-center justify-center rounded hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          onClick={dictation.clearError}
          type="button"
        >
          <Icon icon={Cancel01Icon} size={11} />
        </button>
      </div>
    );
  }

  return null;
}

export interface PopoverDictationMicButtonProps {
  readonly dictation: PopoverDictationState;
  readonly disabled: boolean;
}

/**
 * Orca-aligned compact microphone trigger placed immediately to the left of
 * the Send button inside `ActivityPopoverComposer`.
 */
export function PopoverDictationMicButton({
  dictation,
  disabled,
}: PopoverDictationMicButtonProps) {
  const { t } = useTranslation();
  const isRecording = dictation.status === "recording";
  const isBusyTransition =
    dictation.status === "connecting" || dictation.status === "transcribing";
  const isDisabled =
    disabled || isBusyTransition || (!dictation.active && !dictation.available);

  const label = isRecording
    ? t(pm.dictationStop)
    : dictation.status === "transcribing"
      ? t(pm.dictationTranscribing)
      : dictation.status === "connecting"
        ? t(pm.dictationConnecting)
        : t(pm.dictationStart);

  const title =
    !dictation.active && dictation.unavailableReason
      ? dictation.unavailableReason
      : label;

  return (
    <button
      aria-label={label}
      aria-pressed={dictation.active}
      className={cn(
        "inline-flex size-7.5 shrink-0 items-center justify-center rounded-lg transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-35",
        isRecording
          ? "border border-(--app-status-danger-border) bg-(--app-status-danger-surface) text-(--app-status-danger-text)"
          : "text-muted-foreground hover:bg-accent hover:text-foreground",
      )}
      data-dictation-status={dictation.status}
      data-testid="activity-popover-dictate"
      disabled={isDisabled}
      onClick={() => {
        if (isRecording) {
          void dictation.stop();
        } else if (!dictation.active) {
          dictation.start();
        }
      }}
      title={title}
      type="button"
    >
      <Icon
        className={cn(isBusyTransition && "motion-safe:animate-spin")}
        icon={
          isBusyTransition ? RefreshIcon : isRecording ? StopIcon : Mic01Icon
        }
        size={15}
      />
    </button>
  );
}
