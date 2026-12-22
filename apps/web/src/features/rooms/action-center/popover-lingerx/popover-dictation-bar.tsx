import {
  Cancel01Icon,
  Mic01Icon,
  RefreshIcon,
  StopIcon,
} from "@hugeicons/core-free-icons";

import { type RefObject, useRef } from "react";

import { Icon } from "@/components/ui/icon";
import { useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { activityPopoverMessages as pm } from "./activity-popover.messages";
import type { PopoverDictationState } from "./use-popover-dictation";

const LEVEL_WEIGHTS = [0.65, 1, 0.78] as const;

export interface PopoverDictationStatusStripProps {
  readonly dictation: PopoverDictationState;
  readonly onReturnFocus?: () => void;
}

/**
 * Compact inline status strip rendered above the popover input while voice
 * dictation is connecting, recording, or transcribing, plus clean inline
 * notice/error banners that wrap safely on narrow mobile viewports.
 */
function isFocusDroppedOrInside(container: HTMLElement | null): boolean {
  if (typeof document === "undefined") return false;
  const active = document.activeElement;
  if (
    active === null ||
    active === document.body ||
    active === document.documentElement
  ) {
    return true;
  }
  return Boolean(container && container.contains(active));
}

export function PopoverDictationStatusStrip({
  dictation,
  onReturnFocus,
}: PopoverDictationStatusStripProps) {
  const { t } = useTranslation();
  const stripRef = useRef<HTMLDivElement>(null);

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
    const previewText =
      dictation.liveText.trim() ||
      (isRecording && dictation.speechLoading
        ? t(pm.dictationSpeechModelLoading)
        : "");

    return (
      <div
        className="mb-2 flex min-w-0 items-center justify-between gap-2 overflow-hidden rounded-lg border border-border/80 bg-app-surface-soft px-2.5 py-1.5 text-xs"
        data-dictation-speech-loading={
          dictation.speechLoading ? "true" : undefined
        }
        data-dictation-status={dictation.status}
        data-testid="activity-popover-dictation-bar"
        ref={stripRef}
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

          {previewText ? (
            <span
              className="min-w-0 flex-1 truncate text-muted-foreground"
              data-testid="activity-popover-dictation-live-text"
            >
              {previewText}
            </span>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <button
            aria-label={t(pm.dictationCancel)}
            className="inline-flex h-6 items-center gap-1 rounded-md border border-border bg-card px-2 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            data-testid="activity-popover-dictation-cancel"
            onClick={() => {
              dictation.cancel();
              onReturnFocus?.();
            }}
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
            onClick={() => {
              onReturnFocus?.();
              void dictation.stop().finally(() => {
                // Only restore focus if the browser dropped it to body or
                // left it inside the unmounting strip; never steal focus the
                // user already moved to another control (e.g. Note only).
                if (isFocusDroppedOrInside(stripRef.current)) {
                  onReturnFocus?.();
                }
              });
            }}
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
        className="mb-2 flex min-w-0 items-start justify-between gap-2 overflow-hidden rounded-lg border border-(--app-status-danger-border) bg-(--app-status-danger-surface) px-2.5 py-1.5 text-xs text-(--app-status-danger-text)"
        data-testid="activity-popover-dictation-error"
        role="alert"
      >
        <span className="min-w-0 flex-1 break-words leading-4 [overflow-wrap:anywhere]">
          {dictation.errorMessage}
        </span>
        <button
          aria-label={t(pm.dictationClearNotice)}
          className="inline-flex size-5 shrink-0 items-center justify-center rounded hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          onClick={() => {
            dictation.clearError();
            onReturnFocus?.();
          }}
          type="button"
        >
          <Icon icon={Cancel01Icon} size={11} />
        </button>
      </div>
    );
  }

  if (dictation.noticeMessage) {
    return (
      <div
        className="mb-2 flex min-w-0 items-start justify-between gap-2 overflow-hidden rounded-lg border border-app-warning/40 bg-(--app-status-warning-surface) px-2.5 py-1.5 text-xs text-(--app-status-warning-text)"
        data-testid="activity-popover-dictation-notice"
        role="status"
      >
        <span className="min-w-0 flex-1 break-words leading-4 [overflow-wrap:anywhere]">
          {dictation.noticeMessage}
        </span>
        <button
          aria-label={t(pm.dictationClearNotice)}
          className="inline-flex size-5 shrink-0 items-center justify-center rounded hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          onClick={() => {
            dictation.clearNotice();
            onReturnFocus?.();
          }}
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
  readonly buttonRef?: RefObject<HTMLButtonElement | null>;
  readonly dictation: PopoverDictationState;
  readonly disabled: boolean;
  readonly onReturnFocus?: () => void;
}

/**
 * Orca-aligned compact microphone trigger placed immediately to the left of
 * the Send button inside `ActivityPopoverComposer`.
 */
export function PopoverDictationMicButton({
  buttonRef,
  dictation,
  disabled,
  onReturnFocus,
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
          onReturnFocus?.();
          void dictation.stop().finally(() => {
            if (isFocusDroppedOrInside(buttonRef?.current ?? null)) {
              onReturnFocus?.();
            }
          });
        } else if (!dictation.active) {
          dictation.start();
        }
      }}
      ref={buttonRef}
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
